#!/usr/bin/env bash
# Verify Avraxe DNS and, by default, certificate and API readiness at each address.
set -euo pipefail
dns_only=false
if [[ ${1:-} == --dns-only ]]; then
  dns_only=true
  shift
fi
if (( $# < 2 )) || [[ ! "$1" =~ ^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$ ]]; then
  echo "Usage: $0 [--dns-only] HOSTNAME IP [IP ...]" >&2
  exit 2
fi
host="$1"
shift
node --input-type=module - "$host" "$@" <<'JS'
import { resolve4, resolve6 } from "node:dns/promises";
import { isIP } from "node:net";
const [host, ...expected] = process.argv.slice(2);
const normalize = (ip) => isIP(ip) === 6 ? new URL("http://[" + ip + "]/").hostname.slice(1, -1) : ip;
if (expected.some((ip) => !isIP(ip))) throw new Error("Expected DNS addresses must be IP literals");
const result = await Promise.all([resolve4(host), resolve6(host)].map((lookup) => lookup.catch((error) => {
  if (error.code === "ENODATA" || error.code === "ENOTFOUND") return [];
  throw error;
})));
const wanted = [...new Set(expected.map(normalize))].sort();
const actual = [...new Set(result.flat().map(normalize))].sort();
if (wanted.join(",") !== actual.join(",")) throw new Error(`DNS for ${host} returned [${actual}]; expected [${wanted}]`);
console.log(`DNS for ${host}: ${actual.join(", ")}`);
JS
if [[ "$dns_only" == false ]]; then
  for address in "$@"; do
    [[ "$address" != *:* ]] || address="[$address]"
    curl --silent --show-error --fail --noproxy '*' --max-time 10 --resolve "$host:443:$address" "https://$host/readyz" |
      node -e 'const result=JSON.parse(require("node:fs").readFileSync(0,"utf8")); if(result.ready!==true) process.exit(1)'
    echo "Verified HTTPS readiness for $host via $address"
  done
fi
