// A stand-in for Cursor's API: it remembers what each agent was told, so the
// tests can see whose words an agent knows.
const assert = require("node:assert/strict");
const path = require("node:path");
const test = require("node:test");

const agents = new Map();
let nextId = 0;
let failRuns = 0;
const newAgent = (name, text) => {
  const agent = { id: `agent-${(nextId += 1)}`, name, status: "ACTIVE", heard: [text], archived: false };
  agents.set(agent.id, agent);
  return agent;
};
const cursor = async ({ method, url, data }) => {
  const [, id, what] = /\/v1\/agents(?:\/([^/?]+))?(?:\/(runs|archive))?/.exec(url) || [];
  if (url.endsWith("/models")) return { status: 200, data: { items: [] } };
  if (url.endsWith("/stream")) return { status: 404, data: null };
  if (method === "get" && !id) {
    return { status: 200, data: { items: [...agents.values()].filter((agent) => !agent.archived) } };
  }
  if (method === "post" && !id) {
    const agent = newAgent(data.name, data.prompt.text);
    return { status: 200, data: { agent: { id: agent.id }, run: { id: `run-${agent.id}` } } };
  }
  const agent = agents.get(id);
  if (what === "archive") agent.archived = true;
  if (method === "post" && what === "runs") {
    agent.heard.push(data.prompt.text);
    return { status: 200, data: { run: { id: `run-${id}` } } };
  }
  if (failRuns > 0) {
    failRuns -= 1;
    return { status: 200, data: { run: { status: "ERROR", message: "broken" } } };
  }
  return { status: 200, data: { run: { status: "FINISHED", result: `answer of ${id}` } } };
};

const stub = (name, exports) => {
  const file = require.resolve(name);
  require.cache[file] = { id: file, filename: file, loaded: true, exports };
};
stub("axios", cursor);
stub(path.join(__dirname, "aiSettingsStore.js"), { getProviderKey: async () => "test-key" });

const settle = () => new Promise((resolve) => setTimeout(resolve, 30));
const fresh = () => {
  agents.clear();
  failRuns = 0;
  delete require.cache[require.resolve("./cursorAgentClient")];
  return require("./cursorAgentClient");
};
const user = (content) => ({ role: "user", content });
const assistant = (content) => ({ role: "assistant", content });
const agentWith = (text) => [...agents.values()].filter((agent) => agent.heard.some((heard) => heard.includes(text)));

test("an agent found at Cursor is never used: it may know somebody's chat", async () => {
  const client = fresh();
  const old = newAgent("Connect AI Chat", "user: my secret is 4711");
  await client.warmupCursorAgent({});
  await settle();
  await client.completeCursorAgent({ system: "Be kind", messages: [user("What did I say before?")], userId: "bob" });
  await settle();
  assert.equal(old.heard.length, 1);
  assert.equal(agentWith("What did I say before?").length, 1);
});

test("two people who ask at the same moment get two agents", async () => {
  const client = fresh();
  client.warmupCursorAgent({});
  await Promise.all(["ann", "bob"].map((userId) => client.completeCursorAgent({ messages: [user(`I am ${userId}`)], userId })));
  await settle();
  const [ann] = agentWith("I am ann");
  const [bob] = agentWith("I am bob");
  assert.ok(ann && bob);
  assert.notEqual(ann.id, bob.id);
});

test("a chat goes on with its agent, another chat of the same person starts a new one", async () => {
  const client = fresh();
  const first = user("Plan my week");
  const answer = await client.completeCursorAgent({ system: "Be kind", messages: [first], userId: "ann" });
  await client.completeCursorAgent({ system: "Be kind", messages: [first, assistant(answer), user("And Sunday?")], userId: "ann" });
  await settle();
  const [agent] = agentWith("And Sunday?");
  assert.equal(agent, agentWith("Plan my week")[0]);
  assert.match(agent.heard.at(-1), /Continue the same chat/);

  await client.completeCursorAgent({ system: "Translate", messages: [user("Good morning")], userId: "ann" });
  await settle();
  const [other] = agentWith("Good morning");
  assert.notEqual(other, agent);
  assert.match(other.heard.at(-1), /Translate/);
  assert.equal(agent.archived, true);
});

test("long messages are recognised although the apps cut them in the chat so far", async () => {
  const client = fresh();
  const long = `Tell me about ${"the old harbour ".repeat(30)}`;
  await client.completeCursorAgent({ messages: [user(long)], userId: "ann" });
  await client.completeCursorAgent({ messages: [user(`${long.slice(0, 139)}…`), user("Go on")], userId: "ann" });
  await settle();
  assert.match(agentWith("Go on")[0].heard.at(-1), /Continue the same chat/);
});

test("an agent that failed, or that answered nobody known, is put away", async () => {
  const client = fresh();
  failRuns = 1;
  await assert.rejects(client.completeCursorAgent({ messages: [user("first try")], userId: "ann" }), /broken/);
  await client.completeCursorAgent({ messages: [user("no name")], userId: "" });
  await settle();
  assert.equal(agentWith("first try")[0].archived, true);
  assert.equal(agentWith("no name")[0].archived, true);
});
