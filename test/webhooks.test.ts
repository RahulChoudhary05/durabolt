import { describe, it, expect, vi } from "vitest";
import {
  MemoryStore,
  Outbox,
  sendWebhook,
  generateSecret,
  buildSignatureHeader,
  verify,
  SignatureVerificationError,
  SIGNATURE_HEADER,
} from "../src/index.js";

describe("generateSecret", () => {
  it("returns a 64-char hex string (256 bits)", () => {
    const s1 = generateSecret();
    const s2 = generateSecret();
    expect(s1).toMatch(/^[0-9a-f]{64}$/);
    expect(s1).not.toBe(s2); // vanishingly unlikely collision
  });
});

describe("webhook signatures", () => {
  it("verifies a valid signature round-trip", () => {
    const secret = "s3cr3t";
    const body = JSON.stringify({ hello: "world" });
    const header = buildSignatureHeader(secret, body, 1000);

    const res = verify({ secret, body, header, nowSec: 1000 });
    expect(res.timestamp).toBe(1000);
  });

  it("rejects a tampered body", () => {
    const secret = "s3cr3t";
    const header = buildSignatureHeader(secret, "original", 1000);
    expect(() => verify({ secret, body: "tampered", header, nowSec: 1000 })).toThrow(
      SignatureVerificationError,
    );
  });

  it("rejects a wrong secret", () => {
    const header = buildSignatureHeader("right", "body", 1000);
    expect(() => verify({ secret: "wrong", body: "body", header, nowSec: 1000 })).toThrow(
      SignatureVerificationError,
    );
  });

  it("rejects an expired timestamp", () => {
    const header = buildSignatureHeader("s", "b", 1000);
    expect(() =>
      verify({ secret: "s", body: "b", header, nowSec: 1000 + 10_000, toleranceSec: 300 }),
    ).toThrow(SignatureVerificationError);
  });

  it("rejects a malformed header", () => {
    expect(() => verify({ secret: "s", body: "b", header: "garbage" })).toThrow(
      SignatureVerificationError,
    );
  });
});

describe("webhook delivery via the Outbox", () => {
  it("POSTs a valid signed request and resolves on 2xx", async () => {
    const seen: Array<{ url: string; init: RequestInit }> = [];
    const fakeFetch = vi.fn(async (url: string, init: RequestInit) => {
      seen.push({ url, init });
      return new Response("ok", { status: 200 });
    });

    const store = new MemoryStore();
    const outbox = new Outbox(store, { fetchImpl: fakeFetch as unknown as typeof fetch });

    await sendWebhook(store, {
      url: "https://example.com/hook",
      event: "payment.succeeded",
      payload: { a: 1 },
      secret: "sk",
    });

    const result = await outbox.processOnce();

    expect(result.delivered).toBe(1);
    expect(fakeFetch).toHaveBeenCalledOnce();

    const headers = seen[0]!.init.headers as Record<string, string>;
    const sig = headers[SIGNATURE_HEADER];
    expect(sig).toMatch(/^t=\d+,v1=[0-9a-f]+$/);
    // The signature must validate against the exact posted body.
    expect(() =>
      verify({ secret: "sk", body: seen[0]!.init.body as string, header: sig! }),
    ).not.toThrow();
  });

  it("retries when the endpoint returns a non-2xx status", async () => {
    const fakeFetch = vi.fn(async () => new Response("no", { status: 500 }));
    const store = new MemoryStore();
    const outbox = new Outbox(store, {
      fetchImpl: fakeFetch as unknown as typeof fetch,
      backoff: { baseMs: 1, jitter: 0 },
    });

    await sendWebhook(store, {
      url: "https://x/y",
      event: "e",
      payload: {},
      maxAttempts: 2,
    });

    const result = await outbox.processOnce();

    expect(result.retried).toBe(1);
    expect((await store.outboxCounts()).pending).toBe(1);
  });
});
