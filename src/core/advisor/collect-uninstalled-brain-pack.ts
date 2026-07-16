/**
 * advisor/collect-uninstalled-brain-pack.ts — brain-resident packs the user
 * hasn't installed.
 *
 * workspace_dependent (A1): "installed" is a property of the local install
 * ledger (skillpack-state.json) — meaningless on the server side. runAdvisor
 * drops these over MCP. Respects the nag ceiling so a long-ignored pack stops
 * appearing (consistent with the Topology-A advisory; one nag engine).
 */

import { Effect } from 'effect';
import { existsSync } from 'fs';
import { join } from 'path';

import { BrainSql } from '../effect/services.ts';
import type { SourceRow } from '../sources-load.ts';
import { loadSkillpackManifest } from './../skillpack/manifest-v1.ts';
import { loadState, findEntry } from './../skillpack/state.ts';
import { loadNagState, findNag, decideNagAction } from './../skillpack/nag-state.ts';
import { deriveBrainId } from './../skillpack/brain-resident-locate.ts';
import type { AdvisorCollector, AdvisorFinding } from './types.ts';

export const collectUninstalledBrainPack: AdvisorCollector = {
  id: 'uninstalled-brain-pack',
  collect: (ctx) => Effect.gen(function* () {
    if (ctx.remote) return []; // A1: no workspace/install ledger over MCP

    const sql = yield* BrainSql;
    const rows = yield* sql.query(
      `SELECT id, name, local_path, last_commit, last_sync_at, config,
              created_at, archived, newest_content_at
         FROM sources
        ORDER BY (id = 'default') DESC, id`,
    ).pipe(
      Effect.catch(() => sql.query(
        `SELECT id, name, local_path, last_commit, last_sync_at, config, created_at
           FROM sources
          ORDER BY (id = 'default') DESC, id`,
      )),
    );
    const sources = rows as ReadonlyArray<unknown> as ReadonlyArray<SourceRow>;
    const findings: AdvisorFinding[] = [];
    const state = loadState();
    const nag = loadNagState();

    for (const source of sources) {
      if (source.archived === true) continue;
      const localPath = source.local_path;
      if (!localPath || !existsSync(join(localPath, 'skillpack.json'))) continue;

      const manifest = loadSkillpackManifest(localPath);
      if (manifest.brain_resident !== true) continue;

      const entry = findEntry(state, manifest.name);
      const installed = !!entry && entry.version === manifest.version;
      if (installed) continue;

      // Honor the nag ceiling so a long-ignored pack goes quiet.
      const remoteUrl = (source.config as Record<string, unknown>)?.remote_url as string | undefined;
      const brainId = deriveBrainId(remoteUrl ?? null, localPath);
      const decision = decideNagAction(
        findNag(nag, {
          brain_id: brainId,
          source_id: source.id,
          pack_name: manifest.name,
        }),
        { pack_version: manifest.version },
      );
      if (!decision.show) continue;

      findings.push({
        id: `uninstalled_brain_pack:${source.id}:${manifest.name}`,
        severity: 'info',
        title: `Brain source "${source.id}" ships ${manifest.skills.length} skill${manifest.skills.length === 1 ? '' : 's'} you haven't installed (${manifest.name}).`,
        detail: 'These skills were authored for this brain. Install them to get its full operating manual.',
        fix: { command_argv: ['gbrain', 'skillpack', 'scaffold', localPath] },
        collector: 'uninstalled-brain-pack',
        ask_user: true,
        workspace_dependent: true,
      });
    }

    return findings;
  }),
};
