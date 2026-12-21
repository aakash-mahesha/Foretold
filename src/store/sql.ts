// Forge SQL storage for the index. Same IndexReader interface as the in-memory index used by the eval.
//
// Tables
//   doc      one row per document: metadata + the Doc and Features as JSON text
//   posting  (term, doc_id) for every index term of a document (words, technical terms, shingles, entities, mentions)
//   audit    every write the app performs on behalf of a user

import { createHash } from 'node:crypto';
import { sql as forgeSql, migrationRunner } from '@forge/sql';
import { countSql } from './usage';
import type { Doc } from '../core/doc';
import type { Features } from '../core/features';
import { indexTerms } from '../core/features';
import type { IndexReader, IndexStats, Stored } from '../core/match';
import type { BadgeData, RefRole } from '../core/badge';

// Every statement is counted for the admin page's cost panel (src/store/usage.ts); each prepared statement here runs once.
const sql = {
  prepare<T = unknown>(query: string) { countSql(query); return forgeSql.prepare<T>(query); },
};

let schemaReady: Promise<void> | undefined;

/** Idempotent; runs the migrations once per function instance. */
export function ensureSchema(): Promise<void> {
  schemaReady ??= migrationRunner
    .enqueue('v001_doc', `CREATE TABLE IF NOT EXISTS doc (
        id VARCHAR(96) NOT NULL PRIMARY KEY,
        kind VARCHAR(16) NOT NULL,
        status VARCHAR(16) NOT NULL,
        container VARCHAR(64) NOT NULL,
        occurred_at VARCHAR(32) NOT NULL,
        wlen INT NOT NULL, tlen INT NOT NULL, slen INT NOT NULL,
        doc_json MEDIUMTEXT NOT NULL,
        features_json MEDIUMTEXT NOT NULL,
        indexed_at VARCHAR(32) NOT NULL,
        KEY doc_kind_status (kind, status))`)
    .enqueue('v002_posting', `CREATE TABLE IF NOT EXISTS posting (
        term VARCHAR(255) NOT NULL,
        doc_id VARCHAR(96) NOT NULL,
        PRIMARY KEY (term, doc_id),
        KEY posting_doc (doc_id))`)
    .enqueue('v003_audit', `CREATE TABLE IF NOT EXISTS audit (
        id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
        at VARCHAR(32) NOT NULL,
        account_id VARCHAR(128) NOT NULL,
        action VARCHAR(64) NOT NULL,
        target VARCHAR(96) NOT NULL,
        detail MEDIUMTEXT NOT NULL)`)
    .enqueue('v004_badge', `CREATE TABLE IF NOT EXISTS badge (
        issue_id VARCHAR(96) NOT NULL PRIMARY KEY,
        mode VARCHAR(16) NOT NULL,
        project VARCHAR(64) NOT NULL,
        created_at VARCHAR(32) NOT NULL,
        due_date VARCHAR(16),
        flag TINYINT NOT NULL,
        computed_at VARCHAR(32) NOT NULL)`)
    .enqueue('v005_badge_ref', `CREATE TABLE IF NOT EXISTS badge_ref (
        issue_id VARCHAR(96) NOT NULL,
        ref_id VARCHAR(96) NOT NULL,
        role VARCHAR(16) NOT NULL,
        PRIMARY KEY (issue_id, ref_id, role),
        KEY badge_ref_ref (ref_id))`)
    // Fingerprints of the stored Doc and Features: a save with identical content writes nothing.
    .enqueue('v006_doc_fp', 'ALTER TABLE doc ADD COLUMN doc_fp CHAR(40) NULL')
    .enqueue('v007_feat_fp', 'ALTER TABLE doc ADD COLUMN feat_fp CHAR(40) NULL')
    // Backfill: rows indexed before fingerprints existed hold exactly the JSON that upsert hashes (sha1 hex of the
    // UTF-8 text), so one statement fingerprints them and the next crawl skips every unchanged document instead
    // of rewriting all its posting rows.
    .enqueue('v008_fp_backfill', 'UPDATE doc SET doc_fp = SHA1(doc_json), feat_fp = SHA1(features_json) WHERE doc_fp IS NULL')
    .run()
    .then(() => undefined)
    .catch((e) => { schemaReady = undefined; throw e; });
  return schemaReady;
}

const fingerprint = (s: string) => createHash('sha1').update(s).digest('hex');
const chunk = <T>(xs: T[], n: number): T[][] => Array.from({ length: Math.ceil(xs.length / n) }, (_, i) => xs.slice(i * n, i * n + n));
const placeholders = (n: number) => Array(n).fill('?').join(',');

export class SqlIndex implements IndexReader {
  async stats(): Promise<IndexStats> {
    await ensureSchema();
    const r = await sql.prepare<{ n: number; w: number; t: number; s: number }>('SELECT COUNT(*) AS n, AVG(wlen) AS w, AVG(tlen) AS t, AVG(slen) AS s FROM doc').execute();
    const row = r.rows[0] ?? { n: 0, w: 1, t: 1, s: 1 };
    return { n: Number(row.n) || 0, avg: { w: Number(row.w) || 1, t: Number(row.t) || 1, s: Number(row.s) || 1 } };
  }

  async df(terms: string[]): Promise<Record<string, number>> {
    await ensureSchema();
    const out: Record<string, number> = {};
    for (const part of chunk([...new Set(terms)], 400)) {
      const r = await sql.prepare<{ term: string; c: number }>(`SELECT term, COUNT(*) AS c FROM posting WHERE term IN (${placeholders(part.length)}) GROUP BY term`).bindParams(...part).execute();
      for (const row of r.rows) out[row.term] = Number(row.c);
    }
    return out;
  }

  async candidates(terms: string[], limit: number): Promise<string[]> {
    await ensureSchema();
    if (!terms.length) return [];
    const r = await sql.prepare<{ doc_id: string; c: number }>(
      `SELECT doc_id, COUNT(*) AS c FROM posting WHERE term IN (${placeholders(terms.length)}) GROUP BY doc_id ORDER BY c DESC LIMIT ${Math.max(1, Math.min(limit, 500)) | 0}`,
    ).bindParams(...terms).execute();
    return r.rows.map((x) => x.doc_id);
  }

  async load(ids: string[]): Promise<Stored[]> {
    await ensureSchema();
    const out: Stored[] = [];
    // Small batches keep each response far below the 4 MiB limit.
    for (const part of chunk([...new Set(ids)], 40)) {
      const r = await sql.prepare<{ doc_json: string; features_json: string }>(`SELECT doc_json, features_json FROM doc WHERE id IN (${placeholders(part.length)})`).bindParams(...part).execute();
      for (const row of r.rows) out.push({ doc: JSON.parse(row.doc_json), f: JSON.parse(row.features_json) });
    }
    return out;
  }

  /**
   * Saves a document. Writes only what changed: nothing when the content is identical (one small read),
   * only the doc row when just its metadata changed (status, assignee, ...), and the posting rows
   * (hundreds per document) only when its index terms changed. Returns whether anything was written.
   */
  async upsert(doc: Doc, f: Features): Promise<boolean> {
    await ensureSchema();
    const docJson = JSON.stringify(doc), featJson = JSON.stringify(f);
    const docFp = fingerprint(docJson), featFp = fingerprint(featJson);
    const cur = (await sql.prepare<{ doc_fp: string | null; feat_fp: string | null }>('SELECT doc_fp, feat_fp FROM doc WHERE id = ?').bindParams(doc.id).execute()).rows[0];
    if (cur && cur.doc_fp === docFp && cur.feat_fp === featFp) return false;
    await sql.prepare(`INSERT INTO doc (id, kind, status, container, occurred_at, wlen, tlen, slen, doc_json, features_json, indexed_at, doc_fp, feat_fp)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON DUPLICATE KEY UPDATE kind = VALUES(kind), status = VALUES(status), container = VALUES(container), occurred_at = VALUES(occurred_at),
          wlen = VALUES(wlen), tlen = VALUES(tlen), slen = VALUES(slen), doc_json = VALUES(doc_json), features_json = VALUES(features_json), indexed_at = VALUES(indexed_at),
          doc_fp = VALUES(doc_fp), feat_fp = VALUES(feat_fp)`)
      .bindParams(doc.id, doc.kind, doc.status, doc.container.slice(0, 64), doc.occurredAt, Object.keys(f.w).length, f.t.length, f.s.length, docJson, featJson, new Date().toISOString(), docFp, featFp)
      .execute();
    if (cur && cur.feat_fp === featFp) return true; // same index terms: the posting rows are already right
    if (cur) await sql.prepare('DELETE FROM posting WHERE doc_id = ?').bindParams(doc.id).execute();
    const terms = [...new Set(indexTerms(f).map((t) => t.slice(0, 255)))];
    for (const part of chunk(terms, 300)) {
      await sql.prepare(`INSERT IGNORE INTO posting (term, doc_id) VALUES ${part.map(() => '(?, ?)').join(',')}`).bindParams(...part.flatMap((t) => [t, doc.id])).execute();
    }
    return true;
  }

  async remove(id: string): Promise<void> {
    await ensureSchema();
    await sql.prepare('DELETE FROM posting WHERE doc_id = ?').bindParams(id).execute();
    await sql.prepare('DELETE FROM doc WHERE id = ?').bindParams(id).execute();
  }

  /** Open action items, optionally for one service (filtered in code: services live in the JSON). */
  async openActionItems(): Promise<Stored[]> {
    await ensureSchema();
    const r = await sql.prepare<{ doc_json: string; features_json: string }>("SELECT doc_json, features_json FROM doc WHERE kind = 'action' AND status <> 'done' LIMIT 500").execute();
    return r.rows.map((row) => ({ doc: JSON.parse(row.doc_json), f: JSON.parse(row.features_json) }));
  }

  /** Ids of documents of one kind (e.g. every decision page), at most 500. */
  async idsOfKind(kind: Doc['kind'], prefix = ''): Promise<string[]> {
    await ensureSchema();
    const r = await sql.prepare<{ id: string }>('SELECT id FROM doc WHERE kind = ? AND id LIKE ? LIMIT 500').bindParams(kind, `${prefix}%`).execute();
    return r.rows.map((x) => x.id);
  }

  async countsByKind(): Promise<Record<string, number>> {
    await ensureSchema();
    const r = await sql.prepare<{ kind: string; c: number }>('SELECT kind, COUNT(*) AS c FROM doc GROUP BY kind').execute();
    return Object.fromEntries(r.rows.map((x) => [x.kind, Number(x.c)]));
  }
}

// ---------- badge (precomputed per ticket; read on every issue view) ----------

export interface BadgeRow {
  data: BadgeData;
  flag: boolean;
  /** Current index status of every referenced doc (missing = deleted from the index). */
  status: Record<string, Doc['status']>;
}

export const badgeStore = {
  /** One indexed read of the badge row and its references, with each reference's current status. */
  async read(issueId: string): Promise<BadgeRow | undefined> {
    await ensureSchema();
    const b = await sql.prepare<{ mode: string; created_at: string; due_date: string | null; flag: number }>(
      'SELECT mode, created_at, due_date, flag FROM badge WHERE issue_id = ?').bindParams(issueId).execute();
    const row = b.rows[0];
    if (!row) return undefined;
    const r = await sql.prepare<{ ref_id: string; role: string; status: string | null }>(
      'SELECT r.ref_id, r.role, d.status FROM badge_ref r LEFT JOIN doc d ON d.id = r.ref_id WHERE r.issue_id = ?').bindParams(issueId).execute();
    const status: Record<string, Doc['status']> = {};
    for (const x of r.rows) if (x.status) status[x.ref_id] = x.status as Doc['status'];
    return {
      data: { issueId, mode: row.mode as BadgeData['mode'], createdAt: row.created_at, dueDate: row.due_date ?? undefined, refs: r.rows.map((x) => ({ id: x.ref_id, role: x.role as RefRole })) },
      flag: !!Number(row.flag),
      status,
    };
  },

  /** Current status of docs (missing = not in the index). */
  async statuses(ids: string[]): Promise<Record<string, Doc['status']>> {
    await ensureSchema();
    const out: Record<string, Doc['status']> = {};
    for (const part of chunk([...new Set(ids)], 200)) {
      const r = await sql.prepare<{ id: string; status: string }>(`SELECT id, status FROM doc WHERE id IN (${placeholders(part.length)})`).bindParams(...part).execute();
      for (const x of r.rows) out[x.id] = x.status as Doc['status'];
    }
    return out;
  },

  async flagOf(issueId: string): Promise<boolean | undefined> {
    await ensureSchema();
    const r = await sql.prepare<{ flag: number }>('SELECT flag FROM badge WHERE issue_id = ?').bindParams(issueId).execute();
    return r.rows[0] ? !!Number(r.rows[0].flag) : undefined;
  },

  /** Saves a badge, writing only what changed (two small reads when nothing did). Returns whether anything was written. */
  async write(b: BadgeData, project: string, flag: boolean): Promise<boolean> {
    await ensureSchema();
    const proj = project.slice(0, 64), due = b.dueDate ?? null;
    const refs = [...new Map(b.refs.map((r) => [`${r.id}|${r.role}`, r])).values()];
    const [head, oldRefs] = await Promise.all([
      sql.prepare<{ mode: string; project: string; created_at: string; due_date: string | null; flag: number }>(
        'SELECT mode, project, created_at, due_date, flag FROM badge WHERE issue_id = ?').bindParams(b.issueId).execute().then((r) => r.rows[0]),
      sql.prepare<{ ref_id: string; role: string }>('SELECT ref_id, role FROM badge_ref WHERE issue_id = ?').bindParams(b.issueId).execute().then((r) => r.rows),
    ]);
    const sameHead = !!head && head.mode === b.mode && head.project === proj && head.created_at === b.createdAt && (head.due_date ?? null) === due && !!Number(head.flag) === flag;
    const refKeys = (xs: { id: string; role: string }[]) => xs.map((r) => `${r.id}|${r.role}`).sort().join('\n');
    const sameRefs = refKeys(oldRefs.map((r) => ({ id: r.ref_id, role: r.role }))) === refKeys(refs);
    if (sameHead && sameRefs) return false;
    if (!sameHead) {
      await sql.prepare(`INSERT INTO badge (issue_id, mode, project, created_at, due_date, flag, computed_at) VALUES (?, ?, ?, ?, ?, ?, ?)
          ON DUPLICATE KEY UPDATE mode = VALUES(mode), project = VALUES(project), created_at = VALUES(created_at), due_date = VALUES(due_date), flag = VALUES(flag), computed_at = VALUES(computed_at)`)
        .bindParams(b.issueId, b.mode, proj, b.createdAt, due, flag ? 1 : 0, new Date().toISOString()).execute();
    }
    if (sameRefs) return true;
    if (oldRefs.length) await sql.prepare('DELETE FROM badge_ref WHERE issue_id = ?').bindParams(b.issueId).execute();
    for (const part of chunk(refs, 200)) {
      await sql.prepare(`INSERT IGNORE INTO badge_ref (issue_id, ref_id, role) VALUES ${part.map(() => '(?, ?, ?)').join(',')}`)
        .bindParams(...part.flatMap((r) => [b.issueId, r.id, r.role])).execute();
    }
    return true;
  },

  async setFlag(issueId: string, flag: boolean): Promise<void> {
    await ensureSchema();
    await sql.prepare('UPDATE badge SET flag = ? WHERE issue_id = ?').bindParams(flag ? 1 : 0, issueId).execute();
  },

  async remove(issueId: string): Promise<void> {
    await ensureSchema();
    await sql.prepare('DELETE FROM badge_ref WHERE issue_id = ?').bindParams(issueId).execute();
    await sql.prepare('DELETE FROM badge WHERE issue_id = ?').bindParams(issueId).execute();
  },

  /** Badges that count any of these docs (as a repeat, a promise or a source): they must be recomputed when those change. */
  async referencing(ids: string[]): Promise<string[]> {
    await ensureSchema();
    if (!ids.length) return [];
    const r = await sql.prepare<{ issue_id: string }>(`SELECT DISTINCT issue_id FROM badge_ref WHERE ref_id IN (${placeholders(ids.length)}) AND role <> 'self' LIMIT 200`)
      .bindParams(...ids).execute();
    return r.rows.map((x) => x.issue_id);
  },

  /** Every "issue repeats ref" edge (insights: grouping incidents into recurring problems). */
  async repeatEdges(): Promise<[string, string][]> {
    await ensureSchema();
    const r = await sql.prepare<{ issue_id: string; ref_id: string }>("SELECT issue_id, ref_id FROM badge_ref WHERE role = 'repeat' LIMIT 5000").execute();
    return r.rows.map((x) => [x.issue_id.replace(/^jira:/, ''), x.ref_id.replace(/^jira:/, '')]);
  },

  /** Later occurrences: incidents whose badge counts one of these as an earlier repeat (ref id -> issue ids). */
  async repeatsOf(ids: string[]): Promise<Map<string, string[]>> {
    await ensureSchema();
    const out = new Map<string, string[]>();
    if (!ids.length) return out;
    const r = await sql.prepare<{ issue_id: string; ref_id: string }>(`SELECT issue_id, ref_id FROM badge_ref WHERE ref_id IN (${placeholders(ids.length)}) AND role = 'repeat' LIMIT 500`)
      .bindParams(...ids).execute();
    for (const row of r.rows) out.set(row.ref_id, [...(out.get(row.ref_id) ?? []), row.issue_id]);
    return out;
  },

  /** Tickets that can carry a badge (incidents and promises), a page at a time, for the sweep. */
  async eligible(after: string, limit: number): Promise<string[]> {
    await ensureSchema();
    const r = await sql.prepare<{ id: string }>(`SELECT id FROM doc WHERE kind IN ('incident', 'action') AND id > ? ORDER BY id LIMIT ${Math.max(1, Math.min(limit, 200)) | 0}`)
      .bindParams(after).execute();
    return r.rows.map((x) => x.id);
  },

  /** Tickets whose glance is currently shown (used when the admin switches the badge off or on). */
  async flagged(after: string, limit: number): Promise<string[]> {
    await ensureSchema();
    const r = await sql.prepare<{ issue_id: string }>(`SELECT issue_id FROM badge WHERE flag = 1 AND issue_id > ? ORDER BY issue_id LIMIT ${Math.max(1, Math.min(limit, 200)) | 0}`)
      .bindParams(after).execute();
    return r.rows.map((x) => x.issue_id);
  },
};

export async function audit(accountId: string, action: string, target: string, detail: unknown): Promise<void> {
  await ensureSchema();
  await sql.prepare('INSERT INTO audit (at, account_id, action, target, detail) VALUES (?, ?, ?, ?, ?)')
    .bindParams(new Date().toISOString(), accountId || 'unknown', action, target, JSON.stringify(detail)).execute();
}

export async function recentAudit(limit = 20): Promise<{ at: string; account_id: string; action: string; target: string; detail: string }[]> {
  await ensureSchema();
  const r = await sql.prepare<{ at: string; account_id: string; action: string; target: string; detail: string }>(`SELECT at, account_id, action, target, detail FROM audit ORDER BY id DESC LIMIT ${limit | 0}`).execute();
  return r.rows;
}
