import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { createProjectBackup, restoreProjectBackup, verifyProjectBackup } from "./backup-utils";
import { TINY_PNG } from "./image-fixture";

export async function runReviewBackupTests(): Promise<void> {
  const temporary = await fs.mkdtemp(path.join(os.tmpdir(), "review-backup-test-"));
  const assetPath = "data/acceptance-reviews";
  const files = new Map([
    ["review-a/manuscript.md", Buffer.from("Synthetic reviewed manuscript.\n")],
    ["review-a/images/body.png", TINY_PNG],
    ["review-a/manifest.json", Buffer.from('{"reviewed":true}\n')],
  ]);
  try {
    for (const custom of [false, true]) {
      const root = path.join(temporary, custom ? "custom-project" : "default-project");
      const dataDir = custom ? path.join(temporary, "custom-data") : undefined;
      const activeData = dataDir ?? path.join(root, "data");
      const reviews = path.join(activeData, "acceptance-reviews");
      const backupDir = path.join(root, "backups", "snapshot");
      const safetyBackupDir = path.join(root, "backups", "before-restore");
      const sentinel = path.join(root, assetPath, "untouched.txt");
      if (custom) {
        await fs.mkdir(path.dirname(sentinel), { recursive: true });
        await fs.writeFile(sentinel, "inactive data root");
      }
      await fs.mkdir(activeData, { recursive: true });
      const database = new Database(path.join(activeData, "studio.db"));
      try {
        database.exec("CREATE TABLE sample (value TEXT NOT NULL)");
        database.prepare("INSERT INTO sample (value) VALUES (?)").run("fixture");
      } finally {
        database.close();
      }
      for (const [name, bytes] of files) {
        await fs.mkdir(path.dirname(path.join(reviews, name)), { recursive: true });
        await fs.writeFile(path.join(reviews, name), bytes);
      }
      const manifest = await createProjectBackup({ root, dataDir, backupDir });
      assert.ok(!manifest.skipped.includes(assetPath));
      assert.deepEqual(manifest.files.map((file) => file.path).sort(), [
        "data/studio.db", ...Array.from(files.keys(), (name) => `${assetPath}/${name}`),
      ].sort());
      for (const [name, bytes] of files) {
        assert.deepEqual(manifest.files.find((file) => file.path === `${assetPath}/${name}`), {
          path: `${assetPath}/${name}`,
          size: bytes.length,
          sha256: createHash("sha256").update(bytes).digest("hex"),
        });
        const backedUp = path.join(backupDir, assetPath, name);
        assert.deepEqual(await fs.readFile(backedUp), bytes);
        const corrupted = Buffer.from(bytes);
        corrupted[0] ^= 1;
        await fs.writeFile(backedUp, corrupted);
        await assert.rejects(verifyProjectBackup(backupDir), /checksum/);
        await assert.rejects(restoreProjectBackup({
          root, dataDir, backupDir, safetyBackupDir, skipServerCheck: true,
        }), /checksum/);
        await assert.rejects(fs.stat(safetyBackupDir), { code: "ENOENT" });
        assert.deepEqual(await fs.readFile(path.join(reviews, name)), bytes);
        await fs.writeFile(backedUp, bytes);
      }
      assert.deepEqual(await verifyProjectBackup(backupDir), manifest);

      const changed = path.join(reviews, "review-a/manuscript.md");
      await fs.writeFile(changed, "later manuscript");
      await fs.writeFile(path.join(reviews, "later.txt"), "later artifact");
      const restored = await restoreProjectBackup({
        root, dataDir, backupDir, safetyBackupDir, skipServerCheck: true,
      });
      assert.ok(restored.restored.includes(assetPath));
      assert.equal(restored.legacyManifest, false);
      for (const [name, bytes] of files) assert.deepEqual(await fs.readFile(path.join(reviews, name)), bytes);
      await assert.rejects(fs.stat(path.join(reviews, "later.txt")), { code: "ENOENT" });
      await verifyProjectBackup(safetyBackupDir);
      assert.equal(await fs.readFile(path.join(safetyBackupDir, assetPath, "review-a/manuscript.md"), "utf8"), "later manuscript");
      assert.equal(await fs.readFile(path.join(safetyBackupDir, assetPath, "later.txt"), "utf8"), "later artifact");

      await fs.rm(reviews, { recursive: true });
      const missingBackup = path.join(root, "backups", "without-reviews");
      const missing = await createProjectBackup({ root, dataDir, backupDir: missingBackup });
      assert.ok(missing.skipped.includes(assetPath));
      assert.ok(!missing.files.some((file) => file.path.startsWith(`${assetPath}/`)));
      assert.deepEqual(await verifyProjectBackup(missingBackup), missing);
      // 이 경로를 알기 전의 v2 백업에도 복원할 필수 자산을 새로 요구하지 않는다.
      missing.skipped = missing.skipped.filter((name) => name !== assetPath);
      await fs.writeFile(path.join(missingBackup, "manifest.json"), JSON.stringify(missing));
      await fs.mkdir(reviews, { recursive: true });
      await fs.writeFile(path.join(reviews, "current.txt"), "preserve in safety backup");
      const missingSafety = path.join(root, "backups", "before-missing-restore");
      const missingRestored = await restoreProjectBackup({
        root, dataDir, backupDir: missingBackup, safetyBackupDir: missingSafety, skipServerCheck: true,
      });
      assert.ok(!missingRestored.restored.includes(assetPath));
      await assert.rejects(fs.stat(reviews), { code: "ENOENT" });
      await verifyProjectBackup(missingSafety);
      assert.equal(await fs.readFile(path.join(missingSafety, assetPath, "current.txt"), "utf8"), "preserve in safety backup");
      if (custom) assert.equal(await fs.readFile(sentinel, "utf8"), "inactive data root");
    }
  } finally {
    await fs.rm(temporary, { recursive: true, force: true });
  }
}
