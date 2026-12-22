import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import type { Database } from "@/db";
import { profiles, tokens, users } from "@/db/schema";
import { getUntrackedAllergens, normalizeAllergens } from "./allergens";
import { generateOpaqueToken, hashPassword, hashToken, verifyPassword } from "./auth";
import {
  DEFAULT_CITY_COORDS,
  getDefaultAddressForCity,
  TOKEN_TTL_SECONDS,
  type City,
  type Diet,
  type TokenKind,
} from "./constants";
import type { EvalTokenInput, LoginInput, SignupInput, UpdateProfileInput } from "./validation";

export class CoreError extends Error {
  readonly code: string;
  readonly status: number;
  readonly details?: Record<string, unknown>;

  constructor(code: string, message: string, status: number, details?: Record<string, unknown>) {
    super(message);
    this.name = "CoreError";
    this.code = code;
    this.status = status;
    this.details = details;
  }
}

export interface ProfileDTO {
  user_id: string;
  email: string;
  is_eval: boolean;
  display_name: string | null;
  city: City;
  address_text: string;
  address_lat: number;
  address_lng: number;
  diet: Diet;
  allergens: string[];
  untracked_allergens: string[];
  default_budget_inr: number | null;
  updated_at: string;
}

function toProfileDTO(
  user: { id: string; email: string; isEval: boolean },
  profile: typeof profiles.$inferSelect,
): ProfileDTO {
  return {
    user_id: user.id,
    email: user.email,
    is_eval: user.isEval,
    display_name: profile.displayName,
    city: profile.city as City,
    address_text: profile.addressText,
    address_lat: profile.addressLat,
    address_lng: profile.addressLng,
    diet: profile.diet as Diet,
    allergens: profile.allergens,
    untracked_allergens: getUntrackedAllergens(profile.allergens),
    default_budget_inr: profile.defaultBudgetInr,
    updated_at: profile.updatedAt.toISOString(),
  };
}

function isUniqueViolation(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const pgErr = err as { code?: string; cause?: { code?: string } };
  return pgErr.code === "23505" || pgErr.cause?.code === "23505";
}

function computeExpiry(kind: TokenKind): Date {
  return new Date(Date.now() + TOKEN_TTL_SECONDS[kind] * 1000);
}

export async function signupUser(
  db: Database,
  input: SignupInput,
): Promise<{ user_id: string; token: string; expires_at: string; profile: ProfileDTO }> {
  const normalizedEmail = input.email.trim().toLowerCase();
  const normalizedAllergens = normalizeAllergens(input.allergens);
  const passwordHash = await hashPassword(input.password);
  const defaultAddr = getDefaultAddressForCity(input.city);
  const coords =
    input.address_lat !== undefined && input.address_lng !== undefined
      ? { lat: input.address_lat, lng: input.address_lng }
      : DEFAULT_CITY_COORDS[input.city];
  const addressText = input.address_text ?? defaultAddr.addressText;

  const rawToken = generateOpaqueToken("session");
  const tokenHash = hashToken(rawToken);
  const expiresAt = computeExpiry("session");

  try {
    return await db.transaction(async (tx) => {
      const [user] = await tx
        .insert(users)
        .values({
          email: normalizedEmail,
          passwordHash,
          isEval: false,
        })
        .returning({ id: users.id, email: users.email, isEval: users.isEval });

      if (!user) {
        throw new Error("Failed to insert user.");
      }

      const [profile] = await tx
        .insert(profiles)
        .values({
          userId: user.id,
          displayName: input.display_name ?? null,
          city: input.city,
          addressText,
          addressLat: coords.lat,
          addressLng: coords.lng,
          diet: input.diet,
          allergens: normalizedAllergens,
          defaultBudgetInr: input.default_budget_inr ?? null,
        })
        .returning();

      if (!profile) {
        throw new Error("Failed to insert profile.");
      }

      await tx.insert(tokens).values({
        userId: user.id,
        tokenHash,
        kind: "session",
        label: "signup",
        expiresAt,
      });

      return {
        user_id: user.id,
        token: rawToken,
        expires_at: expiresAt.toISOString(),
        profile: toProfileDTO(user, profile),
      };
    });
  } catch (err) {
    if (isUniqueViolation(err)) {
      throw new CoreError("EMAIL_EXISTS", "An account with this email already exists.", 409);
    }
    throw err;
  }
}

export async function loginUser(
  db: Database,
  input: LoginInput,
): Promise<{ user_id: string; token: string; expires_at: string; profile: ProfileDTO }> {
  const normalizedEmail = input.email.trim().toLowerCase();

  const rows = await db
    .select({
      user: users,
      profile: profiles,
    })
    .from(users)
    .innerJoin(profiles, eq(profiles.userId, users.id))
    .where(sql`lower(${users.email}) = ${normalizedEmail}`)
    .limit(1);

  const row = rows[0];
  if (!row || row.user.isEval || !row.user.passwordHash) {
    throw new CoreError("INVALID_CREDENTIALS", "Invalid email or password.", 401);
  }

  const ok = await verifyPassword(input.password, row.user.passwordHash);
  if (!ok) {
    throw new CoreError("INVALID_CREDENTIALS", "Invalid email or password.", 401);
  }

  const rawToken = generateOpaqueToken("session");
  const tokenHash = hashToken(rawToken);
  const expiresAt = computeExpiry("session");

  await db.insert(tokens).values({
    userId: row.user.id,
    tokenHash,
    kind: "session",
    label: "login",
    expiresAt,
  });

  return {
    user_id: row.user.id,
    token: rawToken,
    expires_at: expiresAt.toISOString(),
    profile: toProfileDTO(row.user, row.profile),
  };
}

export async function getProfileByUserId(db: Database, userId: string): Promise<ProfileDTO> {
  const rows = await db
    .select({ user: users, profile: profiles })
    .from(users)
    .innerJoin(profiles, eq(profiles.userId, users.id))
    .where(eq(users.id, userId))
    .limit(1);

  const row = rows[0];
  if (!row) {
    throw new CoreError("NOT_FOUND", "Profile not found.", 404);
  }

  return toProfileDTO(row.user, row.profile);
}

export async function updateProfileByUserId(
  db: Database,
  userId: string,
  input: UpdateProfileInput,
): Promise<ProfileDTO> {
  return await db.transaction(async (tx) => {
    const [existingProfile] = await tx
      .select()
      .from(profiles)
      .where(eq(profiles.userId, userId))
      .for("update")
      .limit(1);

    if (!existingProfile) {
      throw new CoreError("NOT_FOUND", "Profile not found.", 404);
    }

    const [user] = await tx
      .select({ id: users.id, email: users.email, isEval: users.isEval })
      .from(users)
      .where(eq(users.id, userId))
      .limit(1);

    if (!user) {
      throw new CoreError("NOT_FOUND", "Profile not found.", 404);
    }

    // Build patch strictly from fields present in the request so concurrent
    // partial updates cannot overwrite untouched columns.
    const patch: Partial<typeof profiles.$inferInsert> = {
      updatedAt: new Date(),
    };

    if (input.display_name !== undefined) {
      patch.displayName = input.display_name;
    }

    if (input.diet !== undefined) {
      patch.diet = input.diet;
    }

    if (input.allergens !== undefined) {
      patch.allergens = normalizeAllergens(input.allergens);
    }

    if (input.default_budget_inr !== undefined) {
      patch.defaultBudgetInr = input.default_budget_inr;
    }

    const hasExplicitCoords = input.address_lat !== undefined && input.address_lng !== undefined;
    const cityChanged = input.city !== undefined && input.city !== existingProfile.city;

    if (input.city !== undefined) {
      patch.city = input.city;
    }

    if (hasExplicitCoords) {
      patch.addressLat = input.address_lat!;
      patch.addressLng = input.address_lng!;
    } else if (cityChanged && input.city !== undefined) {
      const coords = DEFAULT_CITY_COORDS[input.city];
      patch.addressLat = coords.lat;
      patch.addressLng = coords.lng;
    }

    if (input.address_text !== undefined) {
      patch.addressText = input.address_text;
    } else if (cityChanged && !hasExplicitCoords && input.city !== undefined) {
      patch.addressText = getDefaultAddressForCity(input.city).addressText;
    }

    const [updated] = await tx
      .update(profiles)
      .set(patch)
      .where(eq(profiles.userId, userId))
      .returning();

    if (!updated) {
      throw new CoreError("NOT_FOUND", "Profile not found.", 404);
    }

    return toProfileDTO(user, updated);
  });
}

/**
 * Create a fresh eval user with the exact requested profile and return an
 * opaque bearer token (stored hashed in DB).
 */
export async function createEvalUserAndToken(
  db: Database,
  input: EvalTokenInput,
): Promise<{ token: string }> {
  const email = `eval+${randomUUID()}@eval.twiggy.local`;
  const normalizedAllergens = normalizeAllergens(input.allergens);
  const defaultAddr = getDefaultAddressForCity(input.city);
  const rawToken = generateOpaqueToken("eval");
  const tokenHash = hashToken(rawToken);
  const expiresAt = computeExpiry("eval");

  await db.transaction(async (tx) => {
    const [user] = await tx
      .insert(users)
      .values({
        email,
        passwordHash: null,
        isEval: true,
      })
      .returning({ id: users.id });

    if (!user) {
      throw new Error("Failed to insert eval user.");
    }

    await tx.insert(profiles).values({
      userId: user.id,
      displayName: null,
      city: input.city,
      addressText: defaultAddr.addressText,
      addressLat: defaultAddr.addressLat,
      addressLng: defaultAddr.addressLng,
      diet: input.diet,
      allergens: normalizedAllergens,
      defaultBudgetInr: input.budget ?? null,
    });

    await tx.insert(tokens).values({
      userId: user.id,
      tokenHash,
      kind: "eval",
      label: "eval",
      expiresAt,
    });
  });

  return { token: rawToken };
}
