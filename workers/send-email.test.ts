import { describe, expect, it, vi } from "vitest";
import { app } from "./index";
import worker from "./app";
import { storeAttachments } from "./lib/attachments";
import { Folders } from "../shared/folders";

vi.mock("agents", () => ({ routeAgentRequest: vi.fn() }));
vi.mock("./agent", () => ({ EmailAgent: class {} }));
vi.mock("./mcp", () => ({ EmailMCP: { serve: vi.fn() } }));
vi.mock("./durableObject", () => ({ MailboxDO: class {} }));
vi.mock("./lib/attachments", { spy: true });

// Env for POST /api/v1/mailboxes/:id/emails: BUCKET.head satisfies
// requireMailbox, MAILBOX resolves to a stub accepting the sent copy, and
// EMAIL.send captures the outgoing message for assertions.
function makeSendEnv(mailboxId: string) {
	const sent: Record<string, unknown>[] = [];
	const created: Record<string, unknown>[] = [];
	const put = vi.fn();
	const createEmail = vi.fn(async (_folder: string, email: Record<string, unknown>) => {
		created.push(email);
	});
	const send = vi.fn(async (message: Record<string, unknown>) => {
		sent.push(message);
		return { messageId: "out-1" };
	});
	const env = {
		BUCKET: {
			put,
			async head(key: string) {
				return key === `mailboxes/${mailboxId}.json` ? {} : null;
			},
		},
		MAILBOX: {
			idFromName(name: string) {
				return name;
			},
			get() {
				return { createEmail };
			},
		},
		EMAIL: { send },
	} as never;
	const waited: Promise<unknown>[] = [];
	const executionCtx = {
		waitUntil(p: Promise<unknown>) {
			waited.push(p);
		},
		passThroughOnException() {},
	} as never;
	const flush = () => Promise.all(waited);
	return { env, executionCtx, sent, created, flush, put, createEmail, send, waited };
}

const MAILBOX = "support@demo.test";

function postEmail(
	ctx: ReturnType<typeof makeSendEnv>,
	body: Record<string, unknown>,
) {
	return app.request(
		`/api/v1/mailboxes/${encodeURIComponent(MAILBOX)}/emails`,
		{
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				to: "visitor@example.org",
				from: MAILBOX,
				subject: "Re: your message",
				text: "hello",
				...body,
			}),
		},
		ctx.env,
		ctx.executionCtx,
	);
}

describe("POST /api/v1/mailboxes/:mailboxId/emails reply_to", () => {
	it("E4 defers sending and forwards reply_to to the email service as replyTo", async () => {
		const ctx = makeSendEnv(MAILBOX);
		const res = await postEmail(ctx, { reply_to: "jane@customer.example" });
		expect(res.status).toBe(202);
		expect(await res.json()).toEqual({ id: ctx.created[0].id, status: "sent" });
		expect(ctx.waited).toHaveLength(1);
		await ctx.flush();

		expect(ctx.sent).toHaveLength(1);
		expect(ctx.sent[0].replyTo).toBe("jane@customer.example");

		const rawHeaders = JSON.parse(String(ctx.created[0].raw_headers)) as Array<{
			key: string;
			value: string;
		}>;
		expect(rawHeaders.find((h) => h.key === "reply-to")?.value).toBe(
			"jane@customer.example",
		);
	});

	it("accepts the { email, name } form and omits replyTo when absent", async () => {
		const withName = makeSendEnv(MAILBOX);
		const res = await postEmail(withName, {
			reply_to: { email: "jane@customer.example", name: "Jane Visitor" },
		});
		expect(res.status).toBe(202);
		await withName.flush();
		expect(withName.sent[0].replyTo).toEqual({
			email: "jane@customer.example",
			name: "Jane Visitor",
		});

		const without = makeSendEnv(MAILBOX);
		expect((await postEmail(without, {})).status).toBe(202);
		await without.flush();
		expect(without.sent[0]).not.toHaveProperty("replyTo");
	});
});

describe("POST /api/v1/mailboxes/:mailboxId/emails send rate limit", () => {
	it("accepts more sends than the removed 20/hour and 100/day caps", async () => {
		const ctx = makeSendEnv(MAILBOX);
		const statuses: number[] = [];
		for (let i = 0; i < 120; i++) {
			statuses.push((await postEmail(ctx, { subject: `msg ${i}` })).status);
		}
		await ctx.flush();

		expect(statuses.every((s) => s === 202)).toBe(true);
		expect(statuses).not.toContain(429);
		expect(ctx.sent).toHaveLength(120);
	});
});

const attachments = [
	{ filename: "order.txt", type: "text/plain", content: "aGk=", disposition: "attachment" },
];

describe("POST /api/v1/mailboxes/:mailboxId/emails", () => {
	it("E1 waits for success before writing attachments and the real Sent message ID", async () => {
		const ctx = makeSendEnv(MAILBOX);
		ctx.send.mockImplementationOnce(async () => {
			expect(ctx.put).not.toHaveBeenCalled();
			expect(ctx.createEmail).not.toHaveBeenCalled();
			return { messageId: "order@provider.test" };
		});
		const res = await postEmail(ctx, { sync: true, attachments });
		expect(res.status).toBe(200);
		const result = { id: ctx.created[0].id, status: "sent", message_id: "order@provider.test" };
		expect(result.id).toEqual(expect.any(String));
		expect(await res.json()).toEqual(result);
		expect(ctx.waited).toHaveLength(0);
		expect(ctx.put).toHaveBeenCalledOnce();
		expect(ctx.createEmail).toHaveBeenCalledWith(
			Folders.SENT, expect.objectContaining({ id: result.id, message_id: result.message_id }),
			[expect.objectContaining({ email_id: result.id, filename: "order.txt" })],
		);
		expect(JSON.parse(String(ctx.created[0].raw_headers))).toContainEqual({
			key: "message-id", value: "<order@provider.test>",
		});
	});

	it("E1 reports acceptance even if the subsequent Sent archive fails", async () => {
		const ctx = makeSendEnv(MAILBOX);
		ctx.put.mockRejectedValueOnce(new Error("R2 unavailable"));
		const log = vi.spyOn(console, "error").mockImplementation(() => {});
		try {
			const res = await postEmail(ctx, { sync: true, attachments });
			expect(res.status).toBe(200);
			expect(await res.json()).toMatchObject({ status: "sent", message_id: "out-1" });
			expect(log).toHaveBeenCalledOnce();
		} finally {
			log.mockRestore();
		}
	});

	it.each([
		["E_DAILY_LIMIT_EXCEEDED", 429], ["E_RATE_LIMIT_EXCEEDED", 429],
		["E_SENDER_NOT_VERIFIED", 422], ["E_DOMAIN_NOT_VERIFIED", 422],
		["E_INVALID_ADDRESS", 422], ["E_RESTRICTED_SENDER", 422],
		["E_UNVERIFIED_DOMAIN", 422], ["E_ATTACHMENT_INVALID", 422],
		["E_MESSAGE_TOO_LARGE", 422], ["E_INTERNAL_SERVER_ERROR", 502], [undefined, 502],
	] as const)("E1 returns %s as %i without archiving", async (code, status) => {
		const ctx = makeSendEnv(MAILBOX);
		vi.mocked(storeAttachments).mockClear();
		ctx.send.mockRejectedValueOnce(Object.assign(new Error("send failed"), { code }));
		const res = await postEmail(ctx, { sync: true, attachments });
		expect(res.status).toBe(status);
		expect(await res.json()).toEqual({ error: "send failed", code });
		expect(ctx.createEmail).not.toHaveBeenCalled();
		expect(storeAttachments).not.toHaveBeenCalled();
		expect(ctx.put).not.toHaveBeenCalled();
	});

	it.each(["{}", "{"])("E2 returns 400 for %s through the root Worker", async (body) => {
		const ctx = makeSendEnv(MAILBOX);
		const req = new Request(`https://example.test/api/v1/mailboxes/${MAILBOX}/emails`, {
			method: "POST", body, headers: { "Content-Type": "application/json" },
		});
		const res = await worker.fetch(req, ctx.env, ctx.executionCtx);
		expect(res.status).toBe(400);
		expect(await res.json()).toMatchObject({ error: expect.any(String) });
		expect(ctx.send).not.toHaveBeenCalled();
	});

	it("E3 forwards only safe headers and gives threading fields precedence", async () => {
		const ctx = makeSendEnv(MAILBOX);
		const allowed = {
			"List-Unsubscribe": "<https://example.org/unsubscribe>",
			"List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
			"X-CataBuy-Order": "42", "auto-submitted": "auto-generated",
			"Precedence": "bulk", "Feedback-ID": "order", "x-trace": "42",
		};
		const res = await postEmail(ctx, {
			headers: { ...allowed, "Message-ID": "fake", FROM: "fake", Other: "fake",
				"in-reply-to": "fake", References: "fake" },
			in_reply_to: "parent", references: ["first", "parent"],
		});
		expect(res.status).toBe(202);
		await ctx.flush();
		expect(ctx.sent[0].headers).toEqual({
			...allowed, "In-Reply-To": "<parent>", References: "<first> <parent>",
		});
	});

	it.each([{ "X-Order": "42\r\nBcc: bad" }, { "From\n": "bad" }, { From: "bad\r" }])(
		"E3 rejects header injection before filtering %j", async (headers) => {
			const ctx = makeSendEnv(MAILBOX);
			expect((await postEmail(ctx, { headers })).status).toBe(400);
			expect(ctx.send).not.toHaveBeenCalled();
			expect(ctx.createEmail).not.toHaveBeenCalled();
		},
	);

	it.each([true, false])("E3 sends attachments without archiving for sync=%s", async (sync) => {
		const ctx = makeSendEnv(MAILBOX);
		vi.mocked(storeAttachments).mockClear();
		const res = await postEmail(ctx, { sync, attachments, skip_sent_archive: true });
		expect(res.status).toBe(sync ? 200 : 202);
		await ctx.flush();
		expect(ctx.sent[0].attachments).toMatchObject([{ filename: "order.txt" }]);
		expect(storeAttachments).not.toHaveBeenCalled();
		expect(ctx.put).not.toHaveBeenCalled();
		expect(ctx.createEmail).not.toHaveBeenCalled();
	});
});
