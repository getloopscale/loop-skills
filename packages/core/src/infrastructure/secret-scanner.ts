import { extname } from 'node:path';

import { lintSource } from '@secretlint/core';
import { recommendedRules } from '@secretlint/core/builtin';
import type { SecretLintCoreConfig } from '@secretlint/types';

import {
  type PayloadFile,
  type SecretFinding,
  type SecretScanner,
} from '../index.js';

// @secretlint/core expects flat rule descriptors `{ id, rule: <creator> }` in
// config.rules (preset expansion is the config-loader's job, which we bypass).
// Since secretlint 14 the recommended preset ships inside @secretlint/core as
// `recommendedRules`, under the ids of the former rule packages (#211).
const config: SecretLintCoreConfig = {
  rules: recommendedRules.map((rule) => ({ id: rule.meta.id, rule })),
};

/**
 * secretlint-backed SecretScanner. Scans each extracted text file in-memory
 * (no disk write, no physical file path) using the curated recommended
 * ruleset. Returns only the rule id + file — the raw secret value is never
 * carried (security + Unbreakable Rule 8). `maskSecrets` is on as defence in depth.
 */
export function createSecretlintScanner(): SecretScanner {
  return {
    async scan(files: readonly PayloadFile[]): Promise<readonly SecretFinding[]> {
      const findings: SecretFinding[] = [];
      for (const file of files) {
        const result = await lintSource({
          source: {
            filePath: file.path,
            content: file.content,
            ext: extname(file.path),
            contentType: 'text',
          },
          options: { config, maskSecrets: true, noPhysicFilePath: true },
        });
        for (const message of result.messages) {
          findings.push({ file: file.path, type: message.ruleId });
        }
      }
      return findings;
    },
  };
}
