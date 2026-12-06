const {
  initializeTestEnvironment,
  assertFails,
  assertSucceeds,
} = require("@firebase/rules-unit-testing");
const { test, before, after, beforeEach } = require("node:test");
const fs = require("node:fs");

let testEnv;
const PROJECT_ID = process.env.GCP_PROJECT || "demo-no-project";
const ALICE_UID = "alice_uid_123";
const BOB_UID = "bob_uid_456";

const [emulatorHost, emulatorPortStr] = (
  process.env.FIRESTORE_EMULATOR_HOST || "127.0.0.1:8085"
).split(":");
const emulatorPort = parseInt(emulatorPortStr, 10);

before(async () => {
  const rules = fs.readFileSync("./firestore.rules", "utf8");
  testEnv = await initializeTestEnvironment({
    projectId: PROJECT_ID,
    firestore: {
      rules,
      host: emulatorHost,
      port: emulatorPort,
    },
  });
});

after(async () => {
  if (testEnv) {
    await testEnv.cleanup();
  }
});

beforeEach(async () => {
  if (testEnv) {
    await testEnv.clearFirestore();
  }
});

function validProfile(uid) {
  const now = new Date(Date.now() - 2000);
  return {
    userId: uid,
    email: "alice@nexatech.io",
    workmail: "alice@nexatech.io",
    rememberMe: true,
    displayName: "Alice Chen",
    personaRole: "ADMIN",
    teamName: "Platform Engineering",
    organizationName: "NexaTech",
    licenseActivated: true,
    licenseKey: "NEXA-2026-ECHO",
    createdAt: now,
    updatedAt: now,
  };
}

function validMemoryDoc(uid) {
  const now = new Date(Date.now() - 2000);
  return {
    userId: uid,
    title: "Q2 Redis Cache Stampede Post-Mortem",
    category: "SOLVED_PROBLEM",
    sourceFileName: "PostMortem_Q2.pdf",
    pageRef: "p.3",
    summary: "Mitigated cache stampede using jittered TTL and singleflight locks.",
    content: "Detailed root cause and remediation steps for Redis stampede.",
    pastMistakes: ["Fixed 60s TTL without jitter caused synchronized cache expiry"],
    linkedDocIds: ["doc_2"],
    linkedDocTitles: ["API_Gateway_Timeout.eml"],
    teamName: "Platform Engineering",
    sharedCrossTeam: true,
    createdAt: now,
    updatedAt: now,
  };
}

test("Unauthenticated users are denied across all Project Echo collections", async () => {
  const unauthDb = testEnv.unauthenticatedContext().firestore();

  await assertFails(unauthDb.collection("users").doc(ALICE_UID).get());
  await assertFails(
    unauthDb.collection("users").doc(ALICE_UID).set(validProfile(ALICE_UID))
  );
  await assertFails(
    unauthDb.collection("users").doc(ALICE_UID).collection("memory_documents").get()
  );
  await assertFails(
    unauthDb
      .collection("users")
      .doc(ALICE_UID)
      .collection("authorized_employees")
      .get()
  );
  await assertFails(
    unauthDb.collection("users").doc(ALICE_UID).collection("search_history").get()
  );
  await assertFails(
    unauthDb.collection("users").doc(ALICE_UID).collection("team_radars").get()
  );
});

test("Cross-user isolation blocks Bob from accessing Alice's workspace", async () => {
  await testEnv.withSecurityRulesDisabled(async (ctx) => {
    const db = ctx.firestore();
    await db.collection("users").doc(ALICE_UID).set(validProfile(ALICE_UID));
    await db
      .collection("users")
      .doc(ALICE_UID)
      .collection("memory_documents")
      .doc("doc_1")
      .set(validMemoryDoc(ALICE_UID));
  });

  const bobDb = testEnv.authenticatedContext(BOB_UID).firestore();
  await assertFails(bobDb.collection("users").doc(ALICE_UID).get());
  await assertFails(
    bobDb
      .collection("users")
      .doc(ALICE_UID)
      .update({ personaRole: "EMPLOYEE", updatedAt: new Date(Date.now() - 1000) })
  );
  await assertFails(
    bobDb.collection("users").doc(ALICE_UID).collection("memory_documents").get()
  );
  await assertFails(
    bobDb
      .collection("users")
      .doc(ALICE_UID)
      .collection("memory_documents")
      .doc("doc_1")
      .delete()
  );
});

test("Owner can create and partially update profile, while ghost fields and createdAt mutation fail", async () => {
  const aliceDb = testEnv.authenticatedContext(ALICE_UID).firestore();
  const profileRef = aliceDb.collection("users").doc(ALICE_UID);

  await assertSucceeds(profileRef.set(validProfile(ALICE_UID)));

  await assertSucceeds(
    profileRef.update({
      personaRole: "EMPLOYEE",
      teamName: "Payments Core",
      updatedAt: new Date(Date.now() - 1000),
    })
  );

  // Reject createdAt mutation
  await assertFails(
    profileRef.update({
      createdAt: new Date(Date.now() - 500),
      updatedAt: new Date(Date.now() - 500),
    })
  );

  // Reject ghost field
  await assertFails(
    profileRef.update({
      isSuperAdmin: true,
      updatedAt: new Date(Date.now() - 500),
    })
  );
});

test("Owner memory_documents CRUD, query list, @DocumentId exclusion, and future timestamp rejection", async () => {
  const aliceDb = testEnv.authenticatedContext(ALICE_UID).firestore();
  const docsCol = aliceDb
    .collection("users")
    .doc(ALICE_UID)
    .collection("memory_documents");

  await assertSucceeds(docsCol.doc("doc_1").set(validMemoryDoc(ALICE_UID)));
  await assertSucceeds(docsCol.orderBy("createdAt", "desc").get());

  // Partial update succeeds
  await assertSucceeds(
    docsCol.doc("doc_1").update({
      summary: "Updated jittered TTL summary.",
      updatedAt: new Date(Date.now() - 1000),
    })
  );

  // Reject payload containing @DocumentId 'id' field
  const badWithId = validMemoryDoc(ALICE_UID);
  badWithId.id = "doc_2";
  await assertFails(docsCol.doc("doc_2").set(badWithId));

  // Reject future timestamp
  const badFuture = validMemoryDoc(ALICE_UID);
  badFuture.createdAt = new Date(Date.now() + 60000);
  await assertFails(docsCol.doc("doc_3").set(badFuture));

  await assertSucceeds(docsCol.doc("doc_1").delete());
});

test("Owner authorized_employees, search_history, and team_radars CRUD and validation bounds", async () => {
  const aliceDb = testEnv.authenticatedContext(ALICE_UID).firestore();
  const now = new Date(Date.now() - 2000);
  const userDoc = aliceDb.collection("users").doc(ALICE_UID);

  // Authorized employees with passkey, change passkey, and suspend status
  await assertSucceeds(
    userDoc.collection("authorized_employees").doc("emp_1").set({
      userId: ALICE_UID,
      email: "dev@nexatech.io",
      fullName: "Marcus Vance",
      teamName: "Payments Core",
      roleTitle: "Staff Engineer",
      passkey: "NEXA-8821",
      status: "ACTIVE",
      createdAt: now,
      updatedAt: now,
    })
  );
  await assertSucceeds(
    userDoc.collection("authorized_employees").doc("emp_1").update({
      passkey: "NEXA-9900",
      status: "SUSPENDED",
      updatedAt: new Date(Date.now() - 1000),
    })
  );
  await assertSucceeds(userDoc.collection("authorized_employees").get());

  // Memory BUG category
  const bugDoc = validMemoryDoc(ALICE_UID);
  bugDoc.category = "BUG";
  await assertSucceeds(userDoc.collection("memory_documents").doc("bug_1").set(bugDoc));

  // Search history (append-only: update must fail)
  await assertSucceeds(
    userDoc.collection("search_history").doc("hist_1").set({
      userId: ALICE_UID,
      queryText: "How did we fix Redis cache stampede?",
      mode: "ASK_MEMORY",
      summaryPreview: "Use jittered TTL + singleflight lock per PostMortem_Q2.pdf",
      similarityScore: 86,
      createdAt: now,
    })
  );
  await assertFails(
    userDoc
      .collection("search_history")
      .doc("hist_1")
      .update({ similarityScore: 99 })
  );
  await assertSucceeds(userDoc.collection("search_history").get());

  // Team radars with progressPercent
  await assertSucceeds(
    userDoc.collection("team_radars").doc("rad_1").set({
      userId: ALICE_UID,
      teamName: "Payments Core",
      conversationSummary: "Repeated latency spikes during webhook retries.",
      sharedProblemTitle: "Webhook Retry Storm & Idempotency",
      severity: "HIGH",
      affectedTeams: ["Payments Core", "Platform Engineering"],
      recommendedFix: "Enforce exponential backoff + idempotency keys.",
      progressPercent: 78,
      createdAt: now,
      updatedAt: now,
    })
  );
  await assertSucceeds(userDoc.collection("team_radars").get());
});
