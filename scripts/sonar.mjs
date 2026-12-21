// `npm run sonarQube`: starts a local SonarQube, runs the tests with coverage, scans and
// writes the technical-debt report to .sonar/report.md. Nothing leaves this machine.
// Needs Docker: without it, warns and exits 0 before touching anything.
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";

const HOST = "http://127.0.0.1:9000";
const KEY = "codegraph-hardened";
const SECRET = ".sonar/admin-password";

const run = (cmd, args, env) => execFileSync(cmd, args, { stdio: "inherit", env: { ...process.env, ...env } });
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

/** Why Docker cannot be used, or undefined when the CLI, its compose plugin and the daemon all answer. */
function dockerProblem() {
  const works = (...args) => {
    try {
      execFileSync("docker", args, { stdio: "ignore", timeout: 15_000 });
      return true;
    } catch {
      return false;
    }
  };
  if (!works("--version")) return "Docker is not installed or not in PATH";
  if (!works("compose", "version")) return "the Docker Compose plugin is not available";
  if (!works("info")) return "the Docker daemon is not running or not reachable by this user";
  return undefined;
}

async function api(path, { password, form, method = form ? "POST" : "GET" } = {}) {
  const res = await fetch(`${HOST}/api/${path}`, {
    method,
    headers: password ? { authorization: `Basic ${Buffer.from(`admin:${password}`).toString("base64")}` } : {},
    body: form ? new URLSearchParams(form) : undefined,
  });
  if (!res.ok) throw new Error(`${method} ${path}: HTTP ${res.status} ${await res.text()}`);
  const body = await res.text();
  return body ? JSON.parse(body) : {};
}

async function waitFor(label, check, timeoutMs = 300_000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (await check().catch(() => false)) return;
    await sleep(3000);
  }
  throw new Error(`timed out waiting for ${label}`);
}

/** First run replaces the default admin password with a random one, kept in .sonar/. */
async function adminPassword() {
  const valid = async (password) => (await api("authentication/validate", { password })).valid;
  if (existsSync(SECRET)) {
    const saved = readFileSync(SECRET, "utf-8").trim();
    if (await valid(saved)) return saved;
  }
  if (!(await valid("admin"))) {
    throw new Error("Cannot log in. Reset with: docker compose -f docker/sonar.compose.yml down -v");
  }
  const password = `Aa1!${randomBytes(18).toString("hex")}`;
  writeFileSync(SECRET, password, { mode: 0o600 });
  await api("users/change_password", {
    password: "admin",
    form: { login: "admin", previousPassword: "admin", password },
  });
  return password;
}

async function report(password) {
  const metrics = [
    "ncloc",
    "coverage",
    "duplicated_lines_density",
    "cognitive_complexity",
    "bugs",
    "vulnerabilities",
    "security_hotspots",
    "code_smells",
    "sqale_index",
    "sqale_debt_ratio",
    "sqale_rating",
  ];
  const { component } = await api(`measures/component?component=${KEY}&metricKeys=${metrics.join(",")}`, { password });
  const issues = [];
  for (let page = 1, total = 1; issues.length < total && page <= 20; page++) {
    const res = await api(`issues/search?componentKeys=${KEY}&resolved=false&ps=500&p=${page}`, { password });
    total = res.paging.total;
    issues.push(...res.issues);
  }
  const minutes = (effort = "") =>
    [...effort.matchAll(/(\d+)(d|h|min)/g)].reduce((sum, [, n, u]) => sum + n * { d: 480, h: 60, min: 1 }[u], 0);
  const rank = (key) => {
    const groups = new Map();
    for (const issue of issues) {
      const k = key(issue);
      const g = groups.get(k) ?? { count: 0, minutes: 0, example: issue.message };
      g.count++;
      g.minutes += minutes(issue.effort);
      groups.set(k, g);
    }
    return [...groups].sort((a, b) => b[1].minutes - a[1].minutes || b[1].count - a[1].count);
  };
  const order = ["BLOCKER", "CRITICAL", "MAJOR", "MINOR", "INFO"];
  const where = (i) => `${i.component.replace(`${KEY}:`, "")}:${i.line ?? 1}`;
  const lines = [
    "# SonarQube: technical debt",
    "",
    "| Metric | Value |",
    "|---|---|",
    ...metrics.map((m) => `| ${m} | ${component.measures.find((x) => x.metric === m)?.value ?? "-"} |`),
    "",
    `## By file (${issues.length} open issues)`,
    "",
    "| File | Issues | Minutes |",
    "|---|---|---|",
    ...rank((i) => i.component.replace(`${KEY}:`, ""))
      .slice(0, 10)
      .map(([f, g]) => `| ${f} | ${g.count} | ${g.minutes} |`),
    "",
    "## By rule",
    "",
    "| Rule | Issues | Minutes | Example |",
    "|---|---|---|---|",
    ...rank((i) => i.rule)
      .slice(0, 15)
      .map(([r, g]) => `| ${r} | ${g.count} | ${g.minutes} | ${g.example} |`),
    "",
    "## All issues",
    "",
    ...issues
      .sort((a, b) => order.indexOf(a.severity) - order.indexOf(b.severity))
      .map((i) => `- ${i.severity} ${i.type} \`${where(i)}\` ${i.message} (${i.rule}, ${i.effort ?? "-"})`),
  ];
  writeFileSync(".sonar/report.md", `${lines.join("\n")}\n`);
}

const problem = dockerProblem();
if (problem) {
  console.warn(`WARNING: SonarQube analysis skipped: ${problem}.`);
  process.exit(0);
}

mkdirSync(".sonar", { recursive: true, mode: 0o700 });
mkdirSync("coverage", { recursive: true });
run("docker", ["compose", "-f", "docker/sonar.compose.yml", "up", "-d"]);
await waitFor("SonarQube", async () => (await api("system/status")).status === "UP");
const password = await adminPassword();

run("npm", ["run", "build"]);
run(process.execPath, [
  "--test",
  "--test-timeout=60000",
  "--experimental-test-coverage",
  "--test-coverage-include=src/**",
  "--test-reporter=dot",
  "--test-reporter-destination=stdout",
  "--test-reporter=lcov",
  "--test-reporter-destination=coverage/lcov.info",
  "test/**/*.test.ts",
]);

const name = `scan-${Date.now()}`;
const { token } = await api("user_tokens/generate", { password, form: { name } });
try {
  run("npx", ["--no-install", "sonar-scanner-npm"], { SONAR_HOST_URL: HOST, SONAR_TOKEN: token });
} finally {
  await api("user_tokens/revoke", { password, form: { name } });
}
await waitFor("the analysis", async () => {
  const task = await api(`ce/component?component=${KEY}`, { password });
  if (task.current?.status === "FAILED") throw new Error("analysis failed");
  return task.queue.length === 0 && task.current?.status === "SUCCESS";
});
await report(password);
console.log(`\nReport: .sonar/report.md\nDashboard: ${HOST}/dashboard?id=${KEY} (user admin, password in ${SECRET})`);
