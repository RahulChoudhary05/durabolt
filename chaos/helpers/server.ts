import http from "node:http";

export interface WebhookServer {
  url: string;
  close: () => Promise<void>;
  received: Array<{ id: string; body: string; headers: Record<string, string> }>;
}

export function createWebhookServer(
  options: {
    acceptAfter?: number;
    hang?: boolean;
    rejectAfter?: number;
    failAfterCount?: number;
  } = {},
): Promise<WebhookServer> {
  const { acceptAfter = 0, hang = false, rejectAfter = 0, failAfterCount = Infinity } = options;
  const received: WebhookServer["received"] = [];

  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      let body = "";
      req.on("data", (chunk) => (body += chunk));
      req.on("end", () => {
        received.push({
          id: (req.headers["durabolt-id"] as string) ?? "unknown",
          body,
          headers: req.headers as Record<string, string>,
        });

        if (received.length > failAfterCount) {
          res.writeHead(500);
          res.end("fail");
          return;
        }

        if (hang) {
          // Never respond
          return;
        }

        const delay = Math.max(acceptAfter, rejectAfter);
        setTimeout(() => {
          if (rejectAfter > 0 && rejectAfter >= acceptAfter) {
            res.writeHead(500);
            res.end("rejected");
          } else {
            res.writeHead(200);
            res.end("ok");
          }
        }, delay);
      });
    });

    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (!addr || typeof addr === "string") {
        reject(new Error("failed to bind server"));
        return;
      }
      resolve({
        url: `http://127.0.0.1:${addr.port}`,
        close: () => new Promise((r) => server.close(() => r())),
        received,
      });
    });
  });
}
