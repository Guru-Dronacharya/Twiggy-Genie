import { and, desc, eq } from "drizzle-orm";
import type { Database } from "@/db";
import { agentSessions } from "@/db/schema";
import type { PendingConfirmationState } from "./confirmationGate";
import type { SpokenConstraints } from "./constraints";

export interface AgentSessionDTO {
  id: string;
  turn_index: number;
  spoken_constraints: SpokenConstraints;
  pending_confirmation: PendingConfirmationState | null;
}

function toDTO(row: typeof agentSessions.$inferSelect): AgentSessionDTO {
  return {
    id: row.id,
    turn_index: row.turnIndex,
    spoken_constraints: (row.spokenConstraints ?? {}) as SpokenConstraints,
    pending_confirmation: (row.pendingConfirmation ?? null) as PendingConfirmationState | null,
  };
}

export async function createAgentSession(db: Database, userId: string): Promise<AgentSessionDTO> {
  const [row] = await db
    .insert(agentSessions)
    .values({
      userId,
      turnIndex: 0,
      spokenConstraints: {},
      pendingConfirmation: null,
    })
    .returning();

  if (!row) {
    throw new Error("Failed to create agent session.");
  }
  return toDTO(row);
}

export async function getOrCreateAgentSession(
  db: Database,
  userId: string,
  sessionId?: string,
): Promise<AgentSessionDTO> {
  if (sessionId) {
    const [existing] = await db
      .select()
      .from(agentSessions)
      .where(and(eq(agentSessions.id, sessionId), eq(agentSessions.userId, userId)))
      .limit(1);
    if (existing) {
      return toDTO(existing);
    }
  }

  const [latest] = await db
    .select()
    .from(agentSessions)
    .where(eq(agentSessions.userId, userId))
    .orderBy(desc(agentSessions.updatedAt))
    .limit(1);

  if (latest) {
    return toDTO(latest);
  }

  return createAgentSession(db, userId);
}

export async function saveAgentSessionState(
  db: Database,
  userId: string,
  sessionId: string,
  patch: {
    turnIndex?: number;
    spokenConstraints?: SpokenConstraints;
    pendingConfirmation?: PendingConfirmationState | null;
  },
): Promise<AgentSessionDTO> {
  const setValues: Partial<typeof agentSessions.$inferInsert> = {
    updatedAt: new Date(),
  };
  if (patch.turnIndex !== undefined) setValues.turnIndex = patch.turnIndex;
  if (patch.spokenConstraints !== undefined) setValues.spokenConstraints = patch.spokenConstraints;
  if (patch.pendingConfirmation !== undefined) {
    setValues.pendingConfirmation = patch.pendingConfirmation;
  }

  const [updated] = await db
    .update(agentSessions)
    .set(setValues)
    .where(and(eq(agentSessions.id, sessionId), eq(agentSessions.userId, userId)))
    .returning();

  if (!updated) {
    throw new Error("Agent session not found.");
  }
  return toDTO(updated);
}
