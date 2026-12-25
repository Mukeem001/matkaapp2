const LEGACY_DEFAULT_ORIGINS = [
  "http://localhost:5173",
  "http://localhost:5174",
  "http://localhost:5175",
  "http://localhost:5176",
  "http://localhost:5177",
  "http://localhost:5178",
  "http://localhost:3000",
  "http://localhost:4000",
  "https://kalyan-matka.online",
];

function normalizeOrigin(value: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error("CORS origins must be valid HTTP or HTTPS URLs");
  }

  if (
    (url.protocol !== "http:" && url.protocol !== "https:") ||
    !url.hostname ||
    url.username ||
    url.password
  ) {
    throw new Error("CORS origins must be valid HTTP or HTTPS URLs without credentials");
  }

  return url.origin;
}

export function parseCorsOrigins(value: string): Set<string> {
  const origins = new Set<string>();
  for (const entry of value.split(",")) {
    const trimmed = entry.trim();
    if (trimmed) origins.add(normalizeOrigin(trimmed));
  }
  return origins;
}

export function getAllowedCorsOrigins(
  env: Readonly<Record<string, string | undefined>>,
): Set<string> {
  if (env.CORS_ALLOWED_ORIGINS !== undefined) {
    return parseCorsOrigins(env.CORS_ALLOWED_ORIGINS);
  }

  const legacyOrigins = [
    env.FRONTEND_URL || "http://localhost:5173",
    env.FRONTEND_URL_WWW,
    env.HOSTINGER_URL,
    ...LEGACY_DEFAULT_ORIGINS,
  ].filter((origin): origin is string => Boolean(origin));

  return parseCorsOrigins(legacyOrigins.join(","));
}

export function isCorsOriginAllowed(
  origin: string,
  allowedOrigins: ReadonlySet<string>,
  isProduction: boolean,
): boolean {
  if (allowedOrigins.has(origin)) return true;
  if (isProduction) return false;

  try {
    const url = new URL(origin);
    return url.protocol === "http:" && ["localhost", "127.0.0.1"].includes(url.hostname);
  } catch {
    return false;
  }
}
