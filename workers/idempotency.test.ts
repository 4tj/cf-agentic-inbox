import { build } from "esbuild";
import { Miniflare } from "miniflare";
import { expect, it } from "vitest";

// Run the actual route, RPC and mailbox migrations against workerd's SQLite.
it("E2 retries failed sends, coalesces concurrent requests and replays successes for 24h", async () => {
	const bundle = await build({
		stdin: {
			resolveDir: process.cwd(),
			contents: `
				import { app } from "./workers/index";
				import { MailboxDO } from "./workers/durableObject";
				export class TestMailbox extends MailboxDO {
					inspect(expire) {
						const sql = this.ctx.storage.sql;
						if (expire) sql.exec("UPDATE idempotency_keys SET expires_at = 0");
						return {
							migration: sql.exec("SELECT name FROM d1_migrations ORDER BY id DESC LIMIT 1").one().name,
							keys: sql.exec("SELECT key, expires_at FROM idempotency_keys ORDER BY key").toArray(),
						};
					}
				}
				let sends = 0;
				export default {
					async fetch(req, env, ctx) {
						if (req.method === "GET") {
							const mailbox = env.MAILBOX.getByName("sales@example.org");
							return Response.json({ sends, ...await mailbox.inspect(req.url.endsWith("/expire")) });
						}
						const EMAIL = { async send() {
							sends++;
							const code = req.headers.get("fail");
							if (code) throw Object.assign(new Error("unavailable"), { code });
							return { messageId: "sent-" + sends };
						} };
						return app.fetch(req, { ...env, EMAIL, BUCKET: { head: async () => ({}) } }, ctx);
					}
				};
			`,
		},
		bundle: true, write: false, format: "esm", external: ["cloudflare:workers"],
	});
	const mf = new Miniflare({
		modules: true, script: bundle.outputFiles[0].text, cf: false,
		compatibilityDate: "2025-11-28",
		durableObjects: { MAILBOX: { className: "TestMailbox", useSQLite: true } },
	});
	const inspect = async (path = "") => (await mf.dispatchFetch("https://local/" + path)).json();
	async function post(key: string, { fail = "", sync = true } = {}) {
		const from = "sales@example.org";
		const res = await mf.dispatchFetch(`https://local/api/v1/mailboxes/${from}/emails`, {
			method: "POST",
			headers: { "Idempotency-Key": key, fail },
			body: JSON.stringify({ from, to: "buyer@example.org", subject: "Order", text: "Hi", sync }),
		});
		return { status: res.status, body: await res.json() };
	}
	try {
		const start = Date.now();
		const [first, concurrent] = await Promise.all([post("order"), post("order")]);
		expect(first).toMatchObject({ status: 200, body: { message_id: "sent-1" } });
		expect(concurrent).toEqual(first);
		expect(await post("order")).toEqual(first);
		const state = await inspect() as { keys: { key: string; expires_at: number }[]; sends: number };
		expect(state.sends).toBe(1);
		const expiry = state.keys.find(row => row.key === "order")!.expires_at;
		expect(expiry).toBeGreaterThanOrEqual(start + 86_400_000);
		expect(expiry).toBeLessThanOrEqual(Date.now() + 86_400_000);

		expect((await post("retry", { fail: "E_INTERNAL_SERVER_ERROR" })).status).toBe(502);
		expect(await post("retry")).toMatchObject({ status: 200, body: { message_id: "sent-3" } });
		expect((await post("limits", { fail: "E_DAILY_LIMIT_EXCEEDED" })).status).toBe(429);
		expect((await post("limits", { fail: "E_SENDER_NOT_VERIFIED" })).status).toBe(422);
		expect(await inspect()).toMatchObject({
			migration: "9_add_idempotency_keys", keys: [{ key: "order" }, { key: "retry" }],
		});

		await inspect("expire");
		expect(await post("order")).toMatchObject({ status: 200, body: { message_id: "sent-6" } });
		expect(await inspect()).toMatchObject({ keys: [{ key: "order" }] });
		const deferred = await post("async", { sync: false });
		expect(deferred.status).toBe(202);
		expect(await post("async", { sync: false })).toEqual(deferred);
		expect(await inspect()).toMatchObject({ sends: 7 });
	} finally {
		await mf.dispose();
	}
});
