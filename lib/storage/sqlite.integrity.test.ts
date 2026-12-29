// @vitest-environment node
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { clearDbCache, getSqliteClient } from "@/lib/drizzle";
import * as storage from "@/lib/storage/sqlite";

let root: string;
let databasePath: string;
let attachmentsRoot: string;
const userId = "owner";
const snippet = {
  id: "snippet-1", userId, title: "Original", description: null, notes: null,
  language: "text", code: "hello", tags: ["original-tag"],
};

function setupStorage() {
  storage.configureLocalStorage({ databasePath, attachmentsRoot });
}

function pendingKeys() {
  return getSqliteClient().prepare("SELECT storage_key FROM pending_attachment_deletions ORDER BY storage_key").all();
}

async function seedAttachment(id = "attachment-1") {
  const key = `users/${userId}/snippets/${snippet.id}/${id}-notes.txt`;
  await storage.storeAttachmentBinary(userId, id, key, new Uint8Array(Buffer.from("hello")));
  await storage.saveAttachment({
    id, userId, snippetId: snippet.id, storageKey: key, fileName: "notes.txt",
    fileSize: 5, mimeType: "text/plain",
  });
  return { key, file: path.join(attachmentsRoot, key) };
}

beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), "cache-integrity-"));
  databasePath = path.join(root, "library.sqlite");
  attachmentsRoot = path.join(root, "attachments");
  setupStorage();
  await storage.ensureLocalUser(userId);
});

afterEach(async () => {
  await clearDbCache();
  await rm(root, { recursive: true, force: true });
});

describe("SQLite data integrity", () => {
  it("rolls back snippet creation if inserting a tag fails", async () => {
    getSqliteClient().exec(`CREATE TRIGGER reject_tag BEFORE INSERT ON snippet_tags
      BEGIN SELECT RAISE(ABORT, 'simulated tag failure'); END;`);
    await expect(storage.createSnippet(snippet)).rejects.toThrow("simulated tag failure");
    expect(await storage.listSnippets(userId)).toEqual([]);
  });

  it("rolls back snippet, search and tag changes together on a failed update", async () => {
    await storage.createSnippet(snippet);
    getSqliteClient().exec(`CREATE TRIGGER reject_tag BEFORE INSERT ON snippet_tags
      WHEN NEW.tag = 'reject' BEGIN SELECT RAISE(ABORT, 'simulated tag failure'); END;`);
    await expect(storage.updateSnippet(userId, snippet.id, { title: "Changed", tags: ["reject"] }))
      .rejects.toThrow("simulated tag failure");
    expect(await storage.getSnippetById(userId, snippet.id)).toMatchObject({ title: "Original", tags: ["original-tag"] });
    expect(await storage.listSnippets(userId, { query: "changed" })).toEqual([]);
    expect(await storage.listSnippets(userId, { query: "original-tag" })).toHaveLength(1);
    await expect(storage.updateSnippet(userId, snippet.id, { title: "Changed", tags: ["new-tag"] })).resolves.toBe(true);
    expect(await storage.listSnippets(userId, { query: "original-tag" })).toEqual([]);
    expect(await storage.listSnippets(userId, { query: "new-tag" })).toMatchObject([{ title: "Changed", tags: ["new-tag"] }]);
  });

  it("does not remove attachment bytes if deletion metadata fails", async () => {
    await storage.createSnippet(snippet);
    const { file } = await seedAttachment();
    getSqliteClient().exec(`CREATE TRIGGER reject_delete BEFORE DELETE ON attachments
      BEGIN SELECT RAISE(ABORT, 'simulated metadata failure'); END;`);
    await expect(storage.deleteAttachment(userId, "attachment-1")).rejects.toThrow("simulated metadata failure");
    expect(await readFile(file, "utf8")).toBe("hello");
    expect(await storage.listAttachments(userId, snippet.id)).toHaveLength(1);
    expect(pendingKeys()).toEqual([]);
    await expect(storage.deleteSnippet(userId, snippet.id)).rejects.toThrow("simulated metadata failure");
    expect(await readFile(file, "utf8")).toBe("hello");
    expect(await storage.getSnippetById(userId, snippet.id)).not.toBeNull();
    expect(pendingKeys()).toEqual([]);
  });

  it("persists a cleanup intent after failed file removal and retries after reopen", async () => {
    await storage.createSnippet(snippet);
    const { key, file } = await seedAttachment();
    // A directory in place of the blob causes nonrecursive removal to fail.
    await rm(file);
    await mkdir(file);
    await expect(storage.deleteAttachment(userId, "attachment-1")).resolves.toBe(true);
    expect(await storage.listAttachments(userId, snippet.id)).toEqual([]);
    expect(pendingKeys()).toEqual([{ storage_key: key }]);
    await clearDbCache();
    await rm(file, { recursive: true });
    await writeFile(file, "hello");
    setupStorage();
    await storage.listSnippets(userId);
    await expect(readFile(file)).rejects.toMatchObject({ code: "ENOENT" });
    expect(pendingKeys()).toEqual([]);
  });

  it("removes committed snippet attachments and tolerates already absent files", async () => {
    await storage.createSnippet(snippet);
    const first = await seedAttachment();
    const second = await seedAttachment("attachment-2");
    await rm(second.file);
    await expect(storage.deleteSnippet(userId, snippet.id)).resolves.toBe(true);
    expect(await storage.getSnippetById(userId, snippet.id)).toBeNull();
    await expect(readFile(first.file)).rejects.toMatchObject({ code: "ENOENT" });
    expect(pendingKeys()).toEqual([]);
  });

  it("adds the cleanup table to an existing database without changing saved snippets", async () => {
    await storage.createSnippet(snippet);
    getSqliteClient().exec("DROP TABLE pending_attachment_deletions");
    await clearDbCache();
    setupStorage();
    expect(await storage.listSnippets(userId)).toMatchObject([{ id: snippet.id, tags: snippet.tags }]);
    expect(pendingKeys()).toEqual([]);
  });
});
