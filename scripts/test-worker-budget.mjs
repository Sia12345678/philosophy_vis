import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const outfile = path.join(
  os.tmpdir(),
  `philosophy-worker-budget-${process.pid}.mjs`,
);
const results = [];
const failures = [];

function check(name, condition, details = "") {
  const passed = Boolean(condition);
  results.push({ name, passed });
  if (!passed) {
    failures.push(details ? `${name}: ${details}` : name);
    console.error(`FAIL ${name}${details ? `: ${details}` : ""}`);
  }
}

function memoryKv() {
  const values = new Map();
  return {
    values,
    async get(key) {
      return values.get(key) ?? null;
    },
    async put(key, value) {
      values.set(key, String(value));
    },
  };
}

function makeEnv(kv, budgetMicroUsd) {
  return {
    ASSETS: {
      async fetch() {
        return new Response("asset", { status: 200 });
      },
    },
    FREE_TRIAL: kv,
    DEEPSEEK_API_KEY: "test-server-key",
    DEEPSEEK_BASE_URL: "https://deepseek.test",
    FREE_BUDGET_MICRO_USD: String(budgetMicroUsd),
  };
}

function chatRequest(visitorId, ip = "198.51.100.10") {
  return new Request("https://example.test/api/chat", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "CF-Connecting-IP": ip,
    },
    body: JSON.stringify({
      visitorId,
      systemPrompt: "x".repeat(4000),
      messages: [{ role: "user", content: "hello" }],
      maxTokens: 900,
    }),
  });
}

function statusRequest(visitorId) {
  return new Request(
    `https://example.test/api/chat/status?visitorId=${visitorId}`,
  );
}

const originalFetch = globalThis.fetch;
let upstreamCalls = 0;
let upstreamMode = "ok";

try {
  await build({
    entryPoints: [path.join(root, "worker/index.ts")],
    bundle: true,
    format: "esm",
    platform: "neutral",
    outfile,
    logLevel: "silent",
  });
  const worker = (await import(pathToFileURL(outfile).href)).default;

  globalThis.fetch = async () => {
    upstreamCalls += 1;
    if (upstreamMode === "fail") {
      return new Response(JSON.stringify({ error: "upstream failed" }), {
        status: 500,
        headers: { "Content-Type": "application/json" },
      });
    }
    return new Response(
      'data: {"choices":[{"delta":{"content":"ok"}}]}\n\ndata: [DONE]\n\n',
      {
        status: 200,
        headers: { "Content-Type": "text/event-stream" },
      },
    );
  };

  const kv = memoryKv();
  const env = makeEnv(kv, 3000);

  const initialStatus = await worker.fetch(
    statusRequest("visitorAAAA1"),
    env,
  );
  const initialPayload = await initialStatus.json();
  check(
    "worker budget: status starts available",
    initialStatus.status === 200 &&
      initialPayload.available === true &&
      initialPayload.budgetExhausted === false,
    JSON.stringify(initialPayload),
  );

  const first = await worker.fetch(chatRequest("visitorAAAA1"), env);
  check(
    "worker budget: first visitor can use the free trial",
    first.status === 200 && upstreamCalls === 1,
    `status=${first.status}, upstream=${upstreamCalls}`,
  );
  await first.text();

  const second = await worker.fetch(
    chatRequest("visitorBBBB2", "198.51.100.11"),
    env,
  );
  const secondPayload = await second.json();
  check(
    "worker budget: the global cap blocks a different visitor",
    second.status === 402 &&
      secondPayload.error === "free_budget_exhausted" &&
      upstreamCalls === 1,
    JSON.stringify({ status: second.status, secondPayload, upstreamCalls }),
  );

  const exhaustedStatus = await worker.fetch(
    statusRequest("visitorBBBB2"),
    env,
  );
  const exhaustedPayload = await exhaustedStatus.json();
  check(
    "worker budget: status reports the shared budget pause",
    exhaustedStatus.status === 200 &&
      exhaustedPayload.available === false &&
      exhaustedPayload.budgetExhausted === true &&
      exhaustedPayload.reason === "budget" &&
      exhaustedPayload.remaining === 10,
    JSON.stringify(exhaustedPayload),
  );

  const refundKv = memoryKv();
  const refundEnv = makeEnv(refundKv, 3000);
  upstreamMode = "fail";
  upstreamCalls = 0;
  const failed = await worker.fetch(chatRequest("visitorCCCC3"), refundEnv);
  check(
    "worker budget: upstream failure does not consume the budget",
    failed.status === 502,
    `status=${failed.status}`,
  );
  upstreamMode = "ok";
  const retry = await worker.fetch(chatRequest("visitorCCCC3"), refundEnv);
  check(
    "worker budget: failed request reservation is refunded",
    retry.status === 200,
    `status=${retry.status}`,
  );
  await retry.text();

  const postRetry = await worker.fetch(
    chatRequest("visitorDDDD4", "198.51.100.12"),
    refundEnv,
  );
  check(
    "worker budget: successful retry is still counted globally",
    postRetry.status === 402,
    `status=${postRetry.status}`,
  );
  await postRetry.text();
} finally {
  globalThis.fetch = originalFetch;
  await fs.rm(outfile, { force: true });
}

if (failures.length) {
  console.error(`\n${failures.length} worker budget check(s) failed.`);
  process.exitCode = 1;
} else {
  console.log(`${results.length} worker budget checks passed.`);
}
