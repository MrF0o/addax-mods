#!/usr/bin/env bash

set -euo pipefail
cd "$(dirname "$0")"
mkdir -p dist
for json in */mod.json; do
    dir=$(dirname "$json")
    version=$(deno eval 'console.log(JSON.parse(Deno.readTextFileSync(Deno.args[0])).version)' "$json")
    [[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+([-+][0-9A-Za-z.-]+)*$ ]] || { echo "$json: bad version '$version'" >&2; exit 1; }
    out="dist/$dir-$version.zip"
    zip -q -r -FS "$out" "$dir" -x "$dir/storage/*"
    echo "$out"
done
