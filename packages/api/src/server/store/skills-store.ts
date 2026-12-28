import { createId } from '@paralleldrive/cuid2';
import { assertPublishable, NonRetriableOperationError, parseVersion, publisherSql, VersionRejectedError } from 'loopscale-skills';
import { embeddings, skillRevisions, skills } from 'loopscale-skills/db';
import { and, asc, eq, gt, isNotNull, isNull, lt, sql } from 'drizzle-orm';

import { type Db } from '../db.js';
import { isUniqueViolation, SkillAlreadyExistsError } from '../persistence/pg-errors.js';

/**
 * The versions already published for this skill, skipping whatever does not parse.
 *
 * `skill_revisions.version` is free text with no CHECK, and `assertPublishable` had never run
 * until now — so older rows may hold `'v1.2'`, `'latest'` or `''`. Letting `parseVersion` throw
 * on those would blow up the publish of a NEW AND VALID version because of stale data, leaving
 * the skill impossible to publish forever. An unreadable version is data to investigate, not a
 * reason to block someone publishing correctly.
 */
async function existingVersions(
  tx: { select: Db['select'] },
  workspaceId: string,
  skillId: string,
): Promise<ReturnType<typeof parseVersion>[]> {
  const rows = await tx
    .select({ version: skillRevisions.version })
    .from(skillRevisions)
    .where(and(
      eq(skillRevisions.workspaceId, workspaceId),
      eq(skillRevisions.skillId, skillId),
      isNotNull(skillRevisions.version),
    ));

  const parsed: ReturnType<typeof parseVersion>[] = [];
  for (const r of rows) {
    if (r.version === null) continue;
    try {
      parsed.push(parseVersion(r.version));
    } catch {
      // Dropped and logged: the publish proceeds, and the bad row stays visible. Structured
      // JSON on stderr, matching how the server reports at `server.ts:243` — a plain
      // `console.warn` is invisible to a log pipeline that parses lines as JSON.
      process.stderr.write(
        `${JSON.stringify({
          level: 'warn',
          msg: 'skills-store: unreadable stored version ignored',
          skill_id: skillId,
          version: r.version,
        })}\n`,
      );
    }
  }
  return parsed;
}

const publisherOfSkill = sql<string>`${sql.raw(publisherSql('"skills"."workspace_id"'))}`;

/** Public skill view (excludes soft-deleted skills). */
export interface SkillView {
  readonly skill_id: string;
  readonly name: string;
  readonly description: string;
  readonly state: string;
  readonly latest_revision_id: string | null;
  /** Eixo de descoberta (M23), texto livre. Ausente = sem categoria. */
  readonly category?: string;
  /** Onde a skill executa (M23): `remote` (carregada) ou `local` (instalada). */
  readonly execution?: string;
  /** Quem enxerga a skill (M14). Escrito por `PUT .../visibility`; devolvido desde o M31. */
  readonly visibility: string;
  /**
   * A revisão VIGENTE tem embedding? (M31)
   *
   * `false` significa invisível à busca semântica — publicada, não achável. A distinção não
   * existia na listagem, e sem ela o operador não sabe por que a skill dele nunca aparece.
   */
  readonly embedded: boolean;
  /**
   * Estágio editorial (M32): `active` · `draft` · `deprecated`.
   *
   * Sem este campo no contrato de leitura, uma skill descontinuada era indistinguível de uma
   * ativa para todo consumidor — SDK, MCP, CLI e painel. A capacidade existia no banco e não
   * chegava a ninguém, que é o mesmo defeito que o `visibility` teve até o M31.
   */
  readonly lifecycle: string;
  /** Habilitação operacional (M32). Reversível, sem juízo editorial. */
  readonly enabled: boolean;
  /** Por que foi descontinuada. Ausente quando o estágio não é `deprecated`. */
  readonly deprecation_reason?: string;
  /** O que usar no lugar. Ausente quando não há substituta declarada. */
  readonly superseded_by?: string;
  readonly create_time: string;
  readonly update_time: string;
}

/**
 * O corpo da skill + o que o consumidor precisa saber ANTES de injetá-lo no prompt (M24).
 *
 * `origin` não é enfeite: uma skill pública é instrução de TERCEIRO que o agente vai seguir.
 * Sem a marca, o consumidor não distingue o que o próprio time publicou do que veio de fora
 * — e essa é justamente a decisão dele.
 */
export interface SkillInstructions {
  readonly skill_id: string;
  readonly instructions: string;
  readonly execution: string;
  readonly origin: 'own' | 'public';
  /** Who published it, when `origin` is `public`. */
  readonly publisher?: string;
}

export interface NewSkillRevision {
  readonly skillId: string;
  readonly name: string;
  readonly description: string;
  /** M23 — eixo de descoberta (texto livre). Ausente = sem categoria. */
  readonly category?: string;
  /** M23 — `remote` (instrução, carregada do servidor) ou `local` (script, via npx). */
  readonly execution?: string;
  /** M27 — versão semântica da revisão. Ausente = skill não versionada (canal não a vê). */
  readonly version?: string;
  readonly payload: Buffer;
  /** Key of the same zip in the bucket. Absent when none is configured. */
  readonly archiveKey?: string;
  readonly contentHash: string;
  readonly frontmatter: Record<string, unknown>;
  /** M3: SKILL.md markdown text — embedding source captured at ingest. */
  readonly skillMd: string;
}

export interface RevisionPayload {
  readonly payload: Buffer;
  /** Key of the same zip in the bucket. Absent when none is configured. */
  readonly archiveKey?: string;
  /** M27 — versão semântica desta revisão. */
  readonly version?: string;
  readonly contentHash: string;
  readonly frontmatter: Record<string, unknown>;
  /** M3: SKILL.md markdown text — embedding source captured at ingest. */
  readonly skillMd: string;
  /**
   * Categoria e modo de execução DESTA revisão.
   *
   * Vivem aqui, e não em `updateMetadata`, porque são declarados no frontmatter — quem os
   * muda é uma publicação nova, não uma edição de metadado por API. Omiti-los congelava as
   * colunas no valor da PRIMEIRA publicação, e `execution` é o que decide se um payload com
   * scripts pode ser servido como instrução remota.
   */
  readonly category?: string;
  readonly execution?: 'remote' | 'local';
}

export interface ListPage {
  readonly skills: SkillView[];
  readonly nextPageToken: string | null;
}

export interface SkillsStore {
  /** Atomic create: insert the skill + its first revision; set latest pointer. */
  createWithRevision(input: NewSkillRevision): Promise<void>;
  /** Append a new immutable revision and move the latest pointer (atomic). */
  addRevision(skillId: string, rev: RevisionPayload): Promise<string>;
  /** Update mutable metadata fields (updateMask). */
  updateMetadata(skillId: string, fields: { name?: string; description?: string }): Promise<void>;
  /** Fetch a live (non-deleted) skill view, or undefined. */
  getView(skillId: string): Promise<SkillView | undefined>;
  /**
   * The body of the current revision. Without `publisher`, a skill of this workspace. With it,
   * the public skill of that publisher: ids repeat between workspaces, so an id alone does not
   * say whose instructions the agent is about to follow.
   */
  getInstructions(skillId: string, publisher?: string): Promise<SkillInstructions | undefined>;
  /** Whether some other workspace has a public skill with this id. */
  isPublicElsewhere(skillId: string): Promise<boolean>;
  /** Keyset-paginated list of live skills (ordered by skill_id). */
  listPaginated(pageSize: number, pageToken: string | null): Promise<ListPage>;
  /** Soft-delete: mark DELETED + reserved_until. Returns whether it existed. */
  softDelete(skillId: string, reservedUntil: Date): Promise<boolean>;
  /** True when the id currently has a non-expired post-delete reservation. */
  isReserved(skillId: string): Promise<boolean>;
}

function toView(row: {
  skillId: string;
  name: string;
  description: string;
  state: string;
  latestRevisionId: string | null;
  category?: string | null;
  execution?: string | null;
  visibility: string;
  embedded: boolean;
  lifecycle: string;
  enabled: boolean;
  deprecationReason?: string | null;
  supersededBy?: string | null;
  createTime: Date;
  updateTime: Date;
}): SkillView {
  return {
    skill_id: row.skillId,
    name: row.name,
    description: row.description,
    // `null` da coluna vira ausente no JSON: `category: null` obrigaria todo consumidor a
    // tratar dois "sem categoria" diferentes.
    ...(typeof row.category === 'string' && row.category !== '' ? { category: row.category } : {}),
    ...(typeof row.execution === 'string' && row.execution !== '' ? { execution: row.execution } : {}),
    state: row.state,
    latest_revision_id: row.latestRevisionId,
    visibility: row.visibility,
    embedded: row.embedded,
    lifecycle: row.lifecycle,
    enabled: row.enabled,
    // Mesma regra do `category`: `null` da coluna vira AUSENTE no JSON. Um
    // `deprecation_reason: null` obrigaria todo consumidor a distinguir dois "sem motivo".
    ...(typeof row.deprecationReason === 'string' && row.deprecationReason !== ''
      ? { deprecation_reason: row.deprecationReason }
      : {}),
    ...(typeof row.supersededBy === 'string' && row.supersededBy !== ''
      ? { superseded_by: row.supersededBy }
      : {}),
    create_time: row.createTime.toISOString(),
    update_time: row.updateTime.toISOString(),
  };
}

const liveColumns = {
  skillId: skills.skillId,
  name: skills.name,
  description: skills.description,
  state: skills.state,
  latestRevisionId: skills.latestRevisionId,
  // M26 — o consumidor precisa destes ANTES de decidir o que fazer com a skill: `execution`
  // diz se ela é carregada ou instalada, e a CLI recusa instalar uma `remote` sem ele.
  category: skills.category,
  execution: skills.execution,
  // M31 — quem opera precisa distinguir PUBLICADA de ACHÁVEL.
  //
  // `visibility` já era escrito (`PUT .../visibility`) e usado num `WHERE`, e nunca devolvido:
  // o operador mudava e não tinha como conferir.
  //
  // `embedded` responde a pergunta que o painel não sabia fazer: uma skill sem embedding é
  // INVISÍVEL à busca semântica, e a listagem a mostrava idêntica a uma achável. Olha a
  // revisão VIGENTE de propósito — indexar uma revisão antiga não torna o conteúdo atual
  // descobrível.
  //
  // `EXISTS` correlacionado, não `JOIN`: o join multiplicaria linhas por revisão e exigiria
  // `DISTINCT`, que força materialização e ordenação numa listagem paginada. O `EXISTS`
  // curto-circuita no primeiro acerto e não altera a cardinalidade — e o índice único
  // `embeddings_revision_provider_model_uq` já cobre a coluna procurada.
  visibility: skills.visibility,
  embedded: sql<boolean>`EXISTS (
    SELECT 1 FROM ${embeddings}
    WHERE ${embeddings.revisionId} = ${skills.latestRevisionId}
  )`,
  // M32 — o ciclo de vida chega ao contrato de leitura. Escrever sem devolver é a mesma
  // dívida que o `visibility` carregou até o M31: o operador muda e não tem como conferir,
  // e a tela do M33 não teria o que mostrar.
  lifecycle: skills.lifecycle,
  enabled: skills.enabled,
  deprecationReason: skills.deprecationReason,
  supersededBy: skills.supersededBy,
  createTime: skills.createTime,
  updateTime: skills.updateTime,
};

/**
 * Rebuild `skills.search_text` (M4 FTS source) from the skill's CURRENT
 * name + description + latest-revision SKILL.md body. Run inside the same write
 * so the lexical index is always consistent — including metadata-only updates
 * that do not create a new revision.
 */
function refreshSearchText(
  executor: { execute: (q: ReturnType<typeof sql>) => Promise<unknown> },
  workspaceId: string,
  skillId: string,
): Promise<unknown> {
  return executor.execute(sql`
    UPDATE skills s
    SET search_text = s.name || ' ' || s.description || ' ' || coalesce(r.skill_md, '')
    FROM skill_revisions r
    WHERE r.revision_id = s.latest_revision_id
      AND s.workspace_id = ${workspaceId}
      AND s.skill_id = ${skillId}
  `);
}

/**
 * Cria um store JA ESCOPADO a um workspace.
 *
 * POR QUE A FACTORY RECEBE O INQUILINO, em vez de cada metodo receber um `workspaceId`:
 * sao 17 operacoes so neste store (52 no conjunto). Com o inquilino como parametro de
 * metodo, basta UMA chamada esquecida para vazar o catalogo inteiro de outro cliente — e o
 * compilador nao ajuda, porque o parametro estaria la, so preenchido errado.
 *
 * Escopando na construcao, o filtro deixa de ser disciplina e vira estrutura: nao existe
 * caminho de codigo que alcance o store sem antes ter resolvido de quem e a requisicao.
 * E o mesmo desenho do `memory.withWorkspace('acme')` do loopmem.
 */
export function createSkillsStore(db: Db, workspaceId: string): SkillsStore {
  /** Todo predicado nasce ancorado no inquilino. */
  const ws = eq(skills.workspaceId, workspaceId);
  return {
    async createWithRevision(input) {
      const revisionId = `rev_${createId()}`;
      await db.transaction(async (tx) => {
        // Free an EXPIRED post-delete tombstone so the id can be recycled (the
        // reservation window having elapsed). A live skill or a still-reserved id
        // does not match here, so the insert below conflicts → typed error.
        const purged = await tx
          .delete(skills)
          .where(
            and(
              ws,
              eq(skills.skillId, input.skillId),
              isNotNull(skills.deletedAt),
              lt(skills.reservedUntil, sql`now()`),
            ),
          )
          .returning({ skillId: skills.skillId });
        if (purged.length > 0) {
          await tx
            .delete(skillRevisions)
            .where(
              and(
                eq(skillRevisions.workspaceId, workspaceId),
                eq(skillRevisions.skillId, input.skillId),
              ),
            );
        }
        try {
          await tx.insert(skills).values({
            workspaceId,
            skillId: input.skillId,
            name: input.name,
            description: input.description,
            // Ausente vira NULL, não string vazia: `''` e `NULL` respondem diferente a
            // `WHERE category = $1` e a agregações, e a mistura produz a categoria
            // fantasma que aparece em toda listagem sem ninguém ter criado.
            ...(input.category !== undefined ? { category: input.category } : {}),
            ...(input.execution !== undefined ? { execution: input.execution } : {}),
            state: 'ACTIVE',
            latestRevisionId: revisionId,
          });
        } catch (err) {
          if (isUniqueViolation(err)) {
            throw new SkillAlreadyExistsError(input.skillId);
          }
          throw err;
        }
        await tx.insert(skillRevisions).values({
          revisionId,
          workspaceId,
          skillId: input.skillId,
          // Ausente vira NULL: uma revisão sem versão é legítima (nem toda skill usa canal),
          // e `''` faria `isNotNull` enxergar uma versão vazia que nenhum range casa.
          ...(input.version !== undefined ? { version: input.version } : {}),
          payload: input.payload,
          ...(input.archiveKey !== undefined ? { archiveKey: input.archiveKey } : {}),
          contentHash: input.contentHash,
          frontmatter: input.frontmatter,
          skillMd: input.skillMd,
        });
        await refreshSearchText(tx, workspaceId, input.skillId);
      });
    },

    async addRevision(skillId, rev) {
      const revisionId = `rev_${createId()}`;
      await db.transaction(async (tx) => {
        const live = await tx
          .select({ skillId: skills.skillId })
          .from(skills)
          .where(and(ws, eq(skills.skillId, skillId), isNull(skills.deletedAt)))
          .for('update');
        if (live.length === 0) throw new NonRetriableOperationError('skill_deleted', `skill ${skillId} was deleted`);
        // One semantic version, one revision. The read happens INSIDE the transaction; even
        // so, two simultaneous publishes both pass it, and it is migration 0015's unique index
        // that closes the window — hence the `catch` just below.
        if (rev.version !== undefined) {
          assertPublishable(
            parseVersion(rev.version),
            await existingVersions(tx, workspaceId, skillId),
          );
        }
        try {
          await tx.insert(skillRevisions).values({
            revisionId,
            workspaceId,
            skillId,
            ...(rev.version !== undefined ? { version: rev.version } : {}),
            payload: rev.payload,
            ...(rev.archiveKey !== undefined ? { archiveKey: rev.archiveKey } : {}),
            contentHash: rev.contentHash,
            frontmatter: rev.frontmatter,
            skillMd: rev.skillMd,
          });
        } catch (err) {
          // Without this, the race the index catches would surface as a 500 — a raw
          // constraint error — instead of naming what happened to the publisher.
          if (isUniqueViolation(err) && rev.version !== undefined) {
            throw new VersionRejectedError('duplicate', `version ${rev.version} already exists`);
          }
          throw err;
        }
        await tx
          .update(skills)
          .set({
            latestRevisionId: revisionId,
            updateTime: new Date(),
            // A revisão nova redefine as duas: republicar declarando `execution: local` tem
            // de desarmar a carga remota, não conviver com ela.
            ...(rev.category !== undefined ? { category: rev.category } : {}),
            ...(rev.execution !== undefined ? { execution: rev.execution } : {}),
          })
          .where(and(ws, eq(skills.skillId, skillId)));
        await refreshSearchText(tx, workspaceId, skillId);
      });
      return revisionId;
    },

    async updateMetadata(skillId, fields) {
      const patch: Record<string, unknown> = { updateTime: new Date() };
      if (fields.name !== undefined) {
        patch['name'] = fields.name;
      }
      if (fields.description !== undefined) {
        patch['description'] = fields.description;
      }
      await db.transaction(async (tx) => {
        const updated = await tx.update(skills).set(patch).where(and(ws, eq(skills.skillId, skillId), isNull(skills.deletedAt)));
        if (updated.rowCount === 0) throw new NonRetriableOperationError('skill_deleted', `skill ${skillId} was deleted`);
        await refreshSearchText(tx, workspaceId, skillId);
      });
    },

    async getView(skillId) {
      const rows = await db
        .select(liveColumns)
        .from(skills)
        .where(and(ws, eq(skills.skillId, skillId), isNull(skills.deletedAt)))
        .limit(1);
      const row = rows[0];
      return row === undefined ? undefined : toView(row);
    },

    async getInstructions(skillId, publisher) {
      // UMA consulta: o corpo mora na revisão, o modo de execução e a visibilidade na skill.
      // Duas idas ao banco abririam janela para ler o corpo de uma revisão que a segunda
      // consulta descobriria pertencer a uma skill apagada.
      const rows = await db
        .select({
          skillId: skills.skillId,
          workspaceId: skills.workspaceId,
          publisher: publisherOfSkill,
          execution: skills.execution,
          instructions: skillRevisions.skillMd,
        })
        .from(skills)
        .innerJoin(
          skillRevisions,
          and(
            eq(skillRevisions.workspaceId, skills.workspaceId),
            eq(skillRevisions.revisionId, skills.latestRevisionId),
          ),
        )
        .where(
          and(
            eq(skills.skillId, skillId),
            isNull(skills.deletedAt),
            publisher === undefined ? ws : and(eq(skills.visibility, 'public'), eq(publisherOfSkill, publisher)),
          ),
        )
        .limit(1);

      const row = rows[0];
      if (row === undefined) return undefined;
      return {
        skill_id: row.skillId,
        instructions: row.instructions,
        execution: row.execution,
        ...(row.workspaceId === workspaceId ? { origin: 'own' } : { origin: 'public', publisher: row.publisher }),
      };
    },

    async isPublicElsewhere(skillId) {
      const rows = await db
        .select({ skillId: skills.skillId })
        .from(skills)
        .where(and(eq(skills.skillId, skillId), eq(skills.visibility, 'public'), isNull(skills.deletedAt)))
        .limit(1);
      return rows.length > 0;
    },

    async listPaginated(pageSize, pageToken) {
      const where =
        pageToken === null
          ? and(ws, isNull(skills.deletedAt))
          : and(ws, isNull(skills.deletedAt), gt(skills.skillId, pageToken));
      const rows = await db
        .select(liveColumns)
        .from(skills)
        .where(where)
        .orderBy(asc(skills.skillId))
        .limit(pageSize + 1);

      const hasMore = rows.length > pageSize;
      const page = hasMore ? rows.slice(0, pageSize) : rows;
      return {
        skills: page.map(toView),
        nextPageToken: hasMore ? (page[page.length - 1]?.skillId ?? null) : null,
      };
    },

    async softDelete(skillId, reservedUntil) {
      const result = await db
        .update(skills)
        .set({ state: 'DELETED', deletedAt: new Date(), reservedUntil, updateTime: new Date() })
        .where(and(ws, eq(skills.skillId, skillId), isNull(skills.deletedAt)))
        .returning({ skillId: skills.skillId });
      return result.length > 0;
    },

    async isReserved(skillId) {
      const rows = await db
        .select({ skillId: skills.skillId })
        .from(skills)
        .where(
          and(
            ws,
            eq(skills.skillId, skillId),
            isNotNull(skills.reservedUntil),
            gt(skills.reservedUntil, sql`now()`),
          ),
        )
        .limit(1);
      return rows.length > 0;
    },
  };
}
