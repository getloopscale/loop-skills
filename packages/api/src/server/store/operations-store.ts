import {
  isTerminalOperationState,
  type Operation,
  type OperationState,
  OperationStateSchema,
} from 'loopscale-skills/contract';
import { operations } from 'loopscale-skills/db';
import { and, eq, sql } from 'drizzle-orm';

import { type Db } from '../db.js';
import { isUniqueViolation } from '../persistence/pg-errors.js';

/** In-progress state an operation starts in, chosen by the job type. */
export type InitialOperationState = 'CREATING' | 'UPDATING' | 'DELETING';

export interface NewOperation {
  readonly operationId: string;
  readonly skillId: string;
  readonly type: string;
  readonly initialState: InitialOperationState;
  /** Optional client idempotency key — a resend with the same key is deduped. */
  readonly idempotencyKey?: string;
}

export interface CreatedOperation {
  readonly operationId: string;
  /** false when an existing operation with the same idempotency key was returned. */
  readonly created: boolean;
}

export interface OperationsStore {
  /** Insert an operation (or return the existing one on idempotency-key conflict). */
  create(input: NewOperation): Promise<CreatedOperation>;
  /** Fetch an operation by id, or undefined if absent. */
  get(operationId: string): Promise<Operation | undefined>;
  /** Whether an operation accepted before this one, on the same skill, has not ended yet. */
  hasEarlierInProgress(operationId: string): Promise<boolean>;
  /** Transition an operation to a new state, optionally with an error. */
  updateState(operationId: string, state: OperationState, error?: string): Promise<void>;
}

function toOperation(row: {
  operationId: string;
  skillId: string;
  type: string;
  state: string;
  error: string | null;
}): Operation {
  const state = OperationStateSchema.parse(row.state);
  return {
    operation_id: row.operationId,
    skill_id: row.skillId,
    type: row.type,
    state,
    done: isTerminalOperationState(state),
    error: row.error,
  };
}

export function createOperationsStore(db: Db, workspaceId: string): OperationsStore {
  async function getByIdempotencyKey(key: string): Promise<Operation | undefined> {
    const rows = await db.select().from(operations).where(and(eq(operations.workspaceId, workspaceId), eq(operations.idempotencyKey, key))).limit(1);
    const row = rows[0];
    return row === undefined ? undefined : toOperation(row);
  }

  return {
    async create(input) {
      const values = {
        // O INQUILINO ENTRA NA ESCRITA, não só nas consultas.
        //
        // Sem esta linha o `default 'default'` da coluna preenchia, e toda operação de
        // qualquer cliente caía em `default`: quem publicava recebia um `operation_id`
        // que a leitura — essa sim escopada — devolvia `404`, e o inquilino `default`
        // enxergava as operações de todos. Nenhum teste pegava porque todos rodavam em
        // `default`, onde o valor errado coincide com o certo.
        workspaceId,
        operationId: input.operationId,
        skillId: input.skillId,
        type: input.type,
        state: input.initialState,
        error: null,
        idempotencyKey: input.idempotencyKey ?? null,
      };
      if (input.idempotencyKey === undefined) {
        await db.insert(operations).values(values);
        return { operationId: input.operationId, created: true };
      }
      try {
        await db.insert(operations).values(values);
        return { operationId: input.operationId, created: true };
      } catch (err) {
        if (isUniqueViolation(err)) {
          const existing = await getByIdempotencyKey(input.idempotencyKey);
          if (existing !== undefined) {
            return { operationId: existing.operation_id, created: false };
          }
        }
        throw err;
      }
    },

    async get(operationId) {
      const rows = await db
        .select()
        .from(operations)
        .where(and(eq(operations.workspaceId, workspaceId), eq(operations.operationId, operationId)))
        .limit(1);
      const row = rows[0];
      return row === undefined ? undefined : toOperation(row);
    },

    async hasEarlierInProgress(operationId) {
      // The process can die between accepting an operation and enqueuing its job. An hour is longer
      // than a job with every retry expired, so past it the operation no longer holds the skill.
      const { rows } = await db.execute(sql`
        SELECT 1
          FROM operations mine
          JOIN operations earlier
            ON earlier.workspace_id = mine.workspace_id
           AND earlier.skill_id = mine.skill_id
           AND earlier.state IN ('CREATING', 'UPDATING', 'DELETING')
           AND (earlier.create_time, earlier.operation_id) < (mine.create_time, mine.operation_id)
           AND earlier.create_time > now() - interval '1 hour'
         WHERE mine.workspace_id = ${workspaceId}
           AND mine.operation_id = ${operationId}
         LIMIT 1
      `);
      return rows.length > 0;
    },

    async updateState(operationId, state, error) {
      await db
        .update(operations)
        .set({ state, error: error ?? null, updateTime: new Date() })
        .where(and(eq(operations.workspaceId, workspaceId), eq(operations.operationId, operationId)));
    },
  };
}
