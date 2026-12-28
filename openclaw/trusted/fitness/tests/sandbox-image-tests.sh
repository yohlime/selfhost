#!/usr/bin/env bash
# Disposable rootless-Podman sandbox-image compatibility tests for the two-DB
# Fitness design. Synthetic fixtures only. Network disabled; no host env/secrets.
set -euo pipefail
TRUSTED_DIR=$(cd "$(dirname "$0")/.." && pwd)
REPO_ROOT=$(cd "$TRUSTED_DIR/../../.." && pwd)
FIXTURE_CSV="$TRUSTED_DIR/tests/fixtures/nutrition-import.csv"
IMAGE="localhost/openshell-agent-sandbox:0.1.11-v1"
TMP=$(mktemp -d /tmp/opencode/phase6a4c1-sandbox.XXXXXX)
trap 'rm -rf "$TMP"' EXIT

make_workspace() {
  local dest="$1"
  mkdir -p "$dest/scripts" "$dest/data" "$dest/skills/food-lookup/scripts"
  cp "$TRUSTED_DIR/remaining.mjs" "$dest/scripts/remaining.mjs"
  cp "$TRUSTED_DIR/workspace/skills/food-lookup/scripts/food.mjs" "$dest/skills/food-lookup/scripts/food.mjs"
  cp "$TRUSTED_DIR/workspace/skills/food-lookup/scripts/import-history.mjs" "$dest/skills/food-lookup/scripts/import-history.mjs"
  cp "$FIXTURE_CSV" "$dest/synthetic-nutrition-import.csv"
  chmod 755 "$dest" "$dest/scripts" "$dest/data" "$dest/skills" "$dest/skills/food-lookup" "$dest/skills/food-lookup/scripts"
  chmod 644 "$dest/scripts/remaining.mjs" "$dest/skills/food-lookup/scripts/food.mjs" "$dest/skills/food-lookup/scripts/import-history.mjs" "$dest/synthetic-nutrition-import.csv"
}

make_meals_db() {
  local dbPath="$1"
  node - "$dbPath" <<'NODE'
const { DatabaseSync } = require('node:sqlite');
const dbPath = process.argv[2];
const db = new DatabaseSync(dbPath);
db.exec(`
CREATE TABLE meals (id TEXT PRIMARY KEY, eaten_at TEXT NOT NULL, local_date TEXT NOT NULL, label TEXT, note TEXT, created_at TEXT NOT NULL);
CREATE TABLE meal_items (
  id TEXT PRIMARY KEY, meal_id TEXT NOT NULL, name TEXT, grams REAL,
  protein_g REAL, kcal REAL, kcal_min REAL, kcal_max REAL, carbs_g REAL, fat_g REAL,
  source TEXT, confidence TEXT, food_id TEXT, created_at TEXT
);
CREATE TABLE nutrition_totals (
  ext_id TEXT NOT NULL, local_date TEXT NOT NULL, kind TEXT NOT NULL, meal TEXT,
  protein_g REAL, kcal_min REAL, kcal_max REAL, carbs_g REAL, fat_g REAL,
  status TEXT, day_status TEXT, note TEXT, source TEXT, imported_at TEXT NOT NULL,
  PRIMARY KEY (ext_id, local_date, kind)
);`);
const im = db.prepare('INSERT INTO meals (id,eaten_at,local_date,label,note,created_at) VALUES (?,?,?,?,?,?)');
const ii = db.prepare('INSERT INTO meal_items (id,meal_id,name,grams,protein_g,kcal,kcal_min,kcal_max,carbs_g,fat_g,source,confidence,food_id,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)');
im.run('m1', '2026-01-15T08:00:00+08:00', '2026-01-15', 'breakfast', null, '2026-01-15T00:00:00.000Z');
ii.run('i1', 'm1', 'Synthetic Range Food', 100, 30.25, 500, 480, 520, 50, 10, 'label', 'label', null, '2026-01-15T00:00:00.000Z');
ii.run('i2', 'm1', 'Synthetic Legacy Point', 50, 20, 300, null, null, 30, 5, 'estimate', 'estimate', null, '2026-01-15T00:00:00.000Z');
db.prepare('INSERT INTO nutrition_totals (ext_id,local_date,kind,meal,protein_g,kcal_min,kcal_max,carbs_g,fat_g,status,day_status,note,source,imported_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)').run('syn-total','2026-01-15','day','ALL',50.25,780,820,80,15,'estimated','complete','synthetic','test','2026-01-15T00:00:00.000Z');
db.close();
NODE
  chmod 644 "$dbPath"
}

make_health_report_db() {
  local outPath="$1"
  local srcDir="$TMP/report-source"
  local stageDir="$TMP/report-stage"
  mkdir -p "$srcDir" "$stageDir"
  chmod 700 "$srcDir" "$stageDir"
  node --input-type=module - "$srcDir/authoritative.db" "$outPath" "$stageDir" <<'NODE'
import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { publishHealthReportSnapshot } from './openclaw/trusted/fitness/health-report-snapshot.mjs';
const [source, dest, staging] = process.argv.slice(2);
const db = new DatabaseSync(source);
db.exec(`
CREATE TABLE daily (local_date TEXT NOT NULL, metric TEXT NOT NULL, source TEXT NOT NULL, value REAL NOT NULL, unit TEXT NOT NULL, provisional INTEGER NOT NULL DEFAULT 0, updated_at TEXT, PRIMARY KEY(local_date,metric,source));
CREATE TABLE exercise_sets (id TEXT PRIMARY KEY, activity_id TEXT, local_date TEXT, activity_name TEXT, exercise TEXT, set_index INTEGER, reps INTEGER, weight_kg REAL, duration_s REAL, rest_s REAL, reviewed INTEGER, fetched_at TEXT);
CREATE TABLE sync_runs (id INTEGER PRIMARY KEY AUTOINCREMENT, run_at TEXT, kind TEXT, status TEXT, added INTEGER, updated INTEGER, workouts_added INTEGER, window_start TEXT, window_end TEXT, error TEXT);
CREATE TABLE sync_state (metric TEXT PRIMARY KEY, last_success TEXT, last_attempt TEXT, consecutive_failures INTEGER, note TEXT);
INSERT INTO daily VALUES ('2026-01-15','weight_kg','synthetic',70.5,'kg',0,'2026-01-15T00:00:00Z');
INSERT INTO exercise_sets VALUES ('s1','act1','2026-01-15','Synthetic Strength','BARBELL_BENCH_PRESS',0,8,40,35,null,1,'2026-01-15T00:00:00Z');
INSERT INTO sync_runs (run_at,kind,status,added,updated,workouts_added,window_start,window_end,error) VALUES ('2026-01-15T01:00:00Z','morning','ok',1,0,1,'2026-01-01','2026-01-15',null);
INSERT INTO sync_state VALUES ('source:garmin','2026-01-15T01:00:00Z','2026-01-15T01:00:00Z',0,'ok');
`);
db.close();
await publishHealthReportSnapshot({ sourceDbPath: source, destPath: dest, stagingDir: staging, now: () => new Date('2026-01-15T21:30:00+08:00') });
NODE
  chmod 644 "$outPath"
}

# 1. Read-only synthetic workspace: staged remaining.mjs reads meals.db in the
# actual sandbox image, with no host credentials/network/trusted-data mount.
RO_WS="$TMP/ro-workspace"
make_workspace "$RO_WS"
make_meals_db "$RO_WS/data/meals.db"
make_health_report_db "$RO_WS/data/health-report.db"
echo "=== sandbox image read-only meals.db test ==="
podman run --rm -i --network none \
  --env HOME=/tmp --env PATH=/usr/local/bin:/usr/bin:/bin \
  --mount type=bind,src="$RO_WS",dst=/sandbox/workspace,readonly \
  "$IMAGE" sh -s <<'INNER'
set -e
echo "node=$(node --version)"
echo "python=$(python3 --version 2>&1)"
node -e "const {DatabaseSync}=require('node:sqlite');const db=new DatabaseSync(':memory:');console.log('node:sqlite='+db.prepare('select sqlite_version() v').get().v);const ro=new DatabaseSync('/sandbox/workspace/data/meals.db',{readOnly:true});console.log('ro_open=ok');try{ro.exec(\"insert into meals (id,eaten_at,local_date,label,note,created_at) values ('x','2026-01-15','2026-01-15',null,null,'2026-01-15')\");console.log('ro_write=UNEXPECTED');process.exit(1)}catch(e){console.log('ro_write=blocked')}ro.close();"
echo -n "remaining_output="
node /sandbox/workspace/scripts/remaining.mjs 2026-01-15
echo "trusted_data_dir_visible=$(test -e /opt/openclaw-fitness-data && echo yes || echo no)"
echo "credential_env_count=$(env | cut -d= -f1 | grep -Ec '^(GARMIN|GOOGLE|HEALTH|.*TOKEN)' || true)"
node -e "const {DatabaseSync}=require('node:sqlite');const h=new DatabaseSync('/sandbox/workspace/data/health-report.db',{readOnly:true});const m=new DatabaseSync('/sandbox/workspace/data/meals.db',{readOnly:true});const meta=Object.fromEntries(h.prepare('select key,value from report_meta').all().map(r=>[r.key,r.value]));const health=h.prepare('select round(avg(value),1) v from daily').get().v;const meals=m.prepare('select count(*) n from nutrition_totals').get().n;console.log('snapshot_schema='+meta.schema+' health_avg='+health+' meals_totals='+meals);h.close();m.close();"
INNER

# 2. Writable synthetic workspace mirror: offline label/log/totals/import and
# remaining calculation using workspace-relative meals.db paths.
RW_WS="$TMP/rw-workspace"
make_workspace "$RW_WS"
chmod -R a+rwX "$RW_WS"
echo "=== sandbox image meal logging + remaining test ==="
podman run --rm -i --network none \
  --env HOME=/tmp --env PATH=/usr/local/bin:/usr/bin:/bin \
  --mount type=bind,src="$RW_WS",dst=/sandbox/workspace \
  "$IMAGE" sh -s <<'INNER'
set -e
cd /sandbox/workspace
node skills/food-lookup/scripts/food.mjs label --name "Synthetic Oats" --brand "Test" --protein 12 --kcal 380 --carbs 60 --fat 7 >/tmp/label1.json
node skills/food-lookup/scripts/food.mjs log "50 g Synthetic Oats" --meal breakfast --date 2026-01-15 >/tmp/log.json
node skills/food-lookup/scripts/food.mjs totals --date 2026-01-15 >/tmp/totals.json
echo -n "remaining_output="
node scripts/remaining.mjs 2026-01-15
node skills/food-lookup/scripts/import-history.mjs synthetic-nutrition-import.csv >/tmp/import.json
node -e "const fs=require('fs'); const t=JSON.parse(fs.readFileSync('/tmp/totals.json','utf8')); const i=JSON.parse(fs.readFileSync('/tmp/import.json','utf8')); console.log('totals_protein='+t.protein_g+' totals_kcal='+t.kcal); console.log('import_foods='+i.foods+' daily_totals='+i.daily_totals);"
test -f data/meals.db
echo "meals_db_created=yes"
INNER

# 3. Host-side verification of the writable fixture after container exit.
echo "=== host verification of disposable fixture ==="
node - "$RW_WS/data/meals.db" <<'NODE'
const { DatabaseSync } = require('node:sqlite');
const p = process.argv[2];
const db = new DatabaseSync(p, { readOnly: true });
const tables = db.prepare("select name from sqlite_schema where type='table' and name not like 'sqlite_%' order by name").all().map((r) => r.name);
const ic = db.prepare('PRAGMA integrity_check').get().integrity_check;
const itemCount = db.prepare('select count(*) n from meal_items').get().n;
const totalCount = db.prepare('select count(*) n from nutrition_totals').get().n;
console.log(JSON.stringify({ integrity: ic, tables, item_count: itemCount, nutrition_totals: totalCount }));
db.close();
NODE

