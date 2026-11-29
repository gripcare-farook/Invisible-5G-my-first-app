export function secureDatabaseUrl(raw) {
  const url = new URL(raw);
  if (!["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)) {
    // Avoid future pg alias changes weakening certificate/hostname verification.
    url.searchParams.delete("uselibpqcompat");
    url.searchParams.set("sslmode", "verify-full");
  }
  return url.toString();
}
