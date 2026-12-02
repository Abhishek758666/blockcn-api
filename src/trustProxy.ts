import { isIP } from "node:net";

const NAMED = new Set(["loopback", "linklocal", "uniquelocal"]);

function validAddress(entry: string): boolean {
  if (NAMED.has(entry)) return true;
  const [address, prefix, extra] = entry.split("/");
  if (extra !== undefined) return false;
  const family = isIP(address);
  if (!family) return false;
  if (prefix === undefined) return true;
  if (!/^\d+$/.test(prefix)) return false;
  return Number(prefix) <= (family === 4 ? 32 : 128);
}

/**
 * TRUST_PROXY → Express's `trust proxy` setting:
 * - `true` / `false` → boolean
 * - digits → number of proxy hops to trust
 * - otherwise a comma-separated list of IPs, CIDR subnets, or `loopback`,
 *   `linklocal`, `uniquelocal`
 * Unset or blank → undefined (leave Express's default). Anything else throws
 * with a message naming the bad entry, so a typo fails at startup instead of
 * crashing on the first request or trusting the wrong hops.
 */
export function parseTrustProxy(value: string | undefined): boolean | number | string[] | undefined {
  const trimmed = value?.trim();
  if (!trimmed) return undefined;
  const lower = trimmed.toLowerCase();
  if (lower === "true") return true;
  if (lower === "false") return false;
  if (/^\d+$/.test(trimmed)) return Number(trimmed);
  const entries = trimmed.split(",").map((entry) => entry.trim());
  const bad = entries.filter((entry) => !validAddress(entry));
  if (bad.length) {
    throw new Error(
      `TRUST_PROXY is not valid: ${bad.map((entry) => JSON.stringify(entry)).join(", ")}. ` +
        "Use true, false, a hop count (e.g. 1), or comma-separated IPs/subnets (e.g. 10.0.0.0/8, loopback).",
    );
  }
  return entries;
}
