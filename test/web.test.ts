import { describe, expect, it } from "vitest";
import {
  buildSignatureHeader,
  generateSecret,
  MemoryStore,
  Outbox,
  sendWebhook,
  SignatureVerificationError,
} from "../src/index.js";
import { verifyWebhookRequest, withIdempotency } from "../src/adapters/web.js";

const request = (key: string | null, body = "{}", path = "/charge") =>
  new Request(`https://api.test${path}`, {
    method: "POST",
    headers: key ? { "idempotency-key": key } : {},
    body,
  });

describe("withIdempotency (Request -> Response)", () => {
  it("runs once per key and replays the response", async () => {
    let calls = 0;
    const POST = withIdempotency(new MemoryStore(), async (req, ctx: { id: string }) => {
      calls++;
      return Response.json({ ...((await req.json()) as object), id: ctx.id, calls }, { status: 201 });
    });

    const first = await POST(request("k", '{"amount":1}'), { id: "x" });
    const replay = await POST(request("k", '{"amount":1}'), { id: "x" });
    expect(first.status).toBe(201);
    expect(replay.status).toBe(201);
    expect(await replay.text()).toBe(await first.text());
    expect(replay.headers.get("idempotent-replayed")).toBe("true");
    expect(calls).toBe(1);

    await POST(request("k", "{}", "/other"), { id: "x" });
    await POST(request(null), { id: "x" });
    expect(calls).toBe(3);
  });

  it("answers 422 on a different body, and 400 when a required key is missing", async () => {
    const POST = withIdempotency(new MemoryStore(), () => new Response("ok"), { required: true });
    await POST(request("k", "a"));
    expect((await POST(request("k", "b"))).status).toBe(422);
    expect((await POST(request(null))).status).toBe(400);
  });

  it("shares one execution between concurrent duplicates", async () => {
    let calls = 0;
    const POST = withIdempotency(new MemoryStore(), async () => {
      calls++;
      await new Promise((r) => setTimeout(r, 30));
      return new Response("done");
    });
    const all = await Promise.all(Array.from({ length: 10 }, () => POST(request("k"))));
    expect(await Promise.all(all.map((r) => r.text()))).toEqual(Array(10).fill("done"));
    expect(calls).toBe(1);
  });

  it("releases the key when the handler throws or returns a 5xx", async () => {
    let calls = 0;
    const POST = withIdempotency(new MemoryStore(), () => {
      if (++calls === 1) throw new Error("boom");
      return new Response(null, { status: calls === 2 ? 500 : 204 });
    });
    await expect(POST(request("k"))).rejects.toThrow("boom");
    expect((await POST(request("k"))).status).toBe(500);
    expect((await POST(request("k"))).status).toBe(204);
    expect((await POST(request("k"))).status).toBe(204);
    expect(calls).toBe(3);
  });

  it("keeps cookies on the original response but does not replay them", async () => {
    const POST = withIdempotency(
      new MemoryStore(),
      () => new Response("x", { headers: { "set-cookie": "session=1" } }),
    );
    expect((await POST(request("k"))).headers.get("set-cookie")).toBe("session=1");
    expect((await POST(request("k"))).headers.get("set-cookie")).toBeNull();
  });
});

describe("verifyWebhookRequest", () => {
  it("verifies what the outbox sends, and exposes the signed message id", async () => {
    const secret = generateSecret("standard");
    const store = new MemoryStore();
    let received: Request | undefined;
    const outbox = new Outbox(store, {
      fetchImpl: async (url, init) => ((received = new Request(url as string, init)), new Response()),
    });
    await sendWebhook(store, { id: "msg_1", url: "https://x.test/", event: "e", payload: { a: 1 }, secret });
    await outbox.processOnce();

    expect(await verifyWebhookRequest(received!.clone(), { secret })).toEqual({
      body: '{"a":1}',
      id: "msg_1",
    });
    await expect(
      verifyWebhookRequest(received!, { secret: generateSecret("standard") }),
    ).rejects.toBeInstanceOf(SignatureVerificationError);
  });

  it("accepts the durabolt format, and rejects unsigned requests", async () => {
    const headers = { "durabolt-signature": buildSignatureHeader("s3cret", "hi") };
    const req = (h: Record<string, string>) =>
      new Request("https://x.test/", { method: "POST", body: "hi", headers: h });
    expect(await verifyWebhookRequest(req(headers), { secret: "s3cret" })).toEqual({
      body: "hi",
      id: undefined,
    });
    await expect(verifyWebhookRequest(req({}), { secret: "s3cret" })).rejects.toThrow();
    await expect(verifyWebhookRequest(req(headers), { secret: "" })).rejects.toThrow();
  });
});
