<?php
/**
 * Minesweeper – Leaderboard-API (PHP + SQLite)
 *
 * Aktionen:
 *   GET  ?action=seed&difficulty=X   -> vergibt einen einmalig nutzbaren Seed
 *   GET  ?action=top&difficulty=X    -> globale Bestenliste (Top N)
 *   POST ?action=submit              -> Replay-Verifikation + Speichern
 *
 * Absicherung gegen gefälschte Scores:
 *   - Server vergibt den Seed (einmalig, mit TTL)
 *   - Der Client muss eine vollständige, regelfüchtige Zugfolge mitschicken,
 *     die das Brett nachSimulation tatsächlich gewinnt (sim.php spiegelt game.js)
 *   - Zeit-Plausibilität: time_ms muss zu den Aktions-Zeitstempeln passen,
 *     Stufen-Bodenwerte + Mindestabstand zwischen Aktionen
 *   - Einmal-Hash je Replay ( UNIQUE ), Rate-Limit pro IP
 *   - Prepared Statements, Namens-Sanitizing, Same-Origin-CORS (optional)
 *
 * Konfiguration (anpassbar):
 */

const LB_DB_PATH = __DIR__ . '/data/leaderboard.sqlite';
const LB_TOP_N = 10;                 // Einträge pro Stufe in der API-Antwort
const LB_SEED_TTL = 10800;           // Sekunden: Gültigkeit eines Seeds (3 h)
const LB_RATE_MAX_PER_HOUR = 12;     // max. Submits pro IP/Stunde
const LB_RATE_MIN_GAP = 20;          // Sekunden Mindestabstand zwischen Submits
const LB_MIN_TIME_MS = [             // Plausibilitäts-Bodenwerte je Stufe
    'beginner' => 5000,
    'intermediate' => 15000,
    'expert' => 30000,
];
const LB_MAX_TIME_MS = 10800000;     // Obergrenze (3 h)
const LB_TIME_TOLERANCE_MS = 2500;   // Toleranz Zeit vs. Aktions-Zeitstempel
const LB_MIN_ACTION_GAP_MS = 8;      // Mindestabstand zweier Aktionen
const LB_MAX_ACTIONS = 3000;         // harte Obergrenze der Zugfolge
const LB_NAME_MAX = 14;              // Zeichen (spiegelt das UI-Maxlength)
const LB_ALLOWED_ORIGINS = [];       // z. B. ['https://spiel.example.com']; leer = nur Same-Origin

require __DIR__ . '/sim.php';

/* ------------------------------------------------------------------ */
/* Infrastruktur                                                        */
/* ------------------------------------------------------------------ */

function lb_now()
{
    return time();
}

function lb_no_cache_headers()
{
    header('Cache-Control: no-store, no-cache, must-revalidate, max-age=0');
    header('Pragma: no-cache');
    header('Expires: Thu, 01 Jan 1970 00:00:00 GMT');
}

function lb_json($payload, $code = 200)
{
    http_response_code($code);
    header('Content-Type: application/json; charset=utf-8');
    lb_no_cache_headers();

    $origin = isset($_SERVER['HTTP_ORIGIN']) ? $_SERVER['HTTP_ORIGIN'] : '';
    if ($origin !== '' && in_array($origin, LB_ALLOWED_ORIGINS, true)) {
        header('Access-Control-Allow-Origin: ' . $origin);
        header('Vary: Origin');
        header('Access-Control-Allow-Headers: Content-Type');
    }
    echo json_encode($payload);
    exit;
}

function lb_open_db()
{
    $dir = dirname(LB_DB_PATH);
    if (!is_dir($dir)) {
        mkdir($dir, 0755, true);
    }
    $pdo = new PDO('sqlite:' . LB_DB_PATH, null, null, [
        PDO::ATTR_ERRMODE => PDO::ERRMODE_EXCEPTION,
        PDO::ATTR_DEFAULT_FETCH_MODE => PDO::FETCH_ASSOC,
    ]);
    $pdo->exec('PRAGMA busy_timeout = 3000');
    $pdo->exec('PRAGMA journal_mode = WAL');

    $pdo->exec('CREATE TABLE IF NOT EXISTS scores (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        difficulty TEXT NOT NULL,
        name TEXT NOT NULL,
        time_ms INTEGER NOT NULL,
        replay_hash TEXT NOT NULL UNIQUE,
        created_at INTEGER NOT NULL
    )');
    $pdo->exec('CREATE INDEX IF NOT EXISTS idx_scores_diff ON scores (difficulty, time_ms)');
    $pdo->exec('CREATE TABLE IF NOT EXISTS seeds (
        seed INTEGER PRIMARY KEY,
        difficulty TEXT NOT NULL,
        issued_at INTEGER NOT NULL,
        used INTEGER NOT NULL DEFAULT 0
    )');
    $pdo->exec('CREATE TABLE IF NOT EXISTS ratelimit (
        ip TEXT PRIMARY KEY,
        last_submit INTEGER NOT NULL,
        hour_start INTEGER NOT NULL,
        hour_count INTEGER NOT NULL
    )');
    return $pdo;
}

/** Alte Seeds + abgelaufene Rate-Limit-Fenster aufräumen (opportunistisch). */
function lb_cleanup($pdo)
{
    $now = lb_now();
    $pdo->prepare('DELETE FROM seeds WHERE issued_at < ?')->execute([$now - LB_SEED_TTL * 2]);
    $pdo->prepare('DELETE FROM ratelimit WHERE hour_start < ?')->execute([$now - 7200]);
}

function lb_sanitize_name($raw)
{
    $name = preg_replace('/[\x00-\x1F\x7F]/u', '', (string) $raw);
    $name = preg_replace('/\s+/u', ' ', $name);
    $name = trim($name);
    if (function_exists('mb_substr')) {
        if (mb_strlen($name) > LB_NAME_MAX) {
            $name = mb_substr($name, 0, LB_NAME_MAX);
        }
    } elseif (strlen($name) > LB_NAME_MAX * 4) {
        $name = substr($name, 0, LB_NAME_MAX * 4);
    }
    return $name === '' ? 'Anonym' : $name;
}

/* ------------------------------------------------------------------ */
/* Routing                                                             */
/* ------------------------------------------------------------------ */

$action = isset($_GET['action']) ? $_GET['action'] : '';
$difficulty = isset($_GET['difficulty']) ? (string) $_GET['difficulty'] : '';

lb_no_cache_headers();

if ($_SERVER['REQUEST_METHOD'] === 'OPTIONS') {
    http_response_code(204);
    exit;
}

if ($action === 'seed' && !isset(SIM_DIFFICULTIES[$difficulty])) {
    lb_json(['ok' => false, 'message' => 'Unbekannte Stufe'], 400);
}

try {
    $pdo = lb_open_db();
    lb_cleanup($pdo);

    switch ($action) {
        /* ---------------- Seed ausgeben ---------------- */
        case 'seed':
            if ($difficulty === '') {
                lb_json(['ok' => false, 'message' => 'difficulty fehlt'], 400);
            }
            $seed = random_int(0, 4294967295);
            $pdo->prepare('INSERT INTO seeds (seed, difficulty, issued_at, used) VALUES (?, ?, ?, 0)')
                ->execute([$seed, $difficulty, lb_now()]);
            lb_json(['ok' => true, 'seed' => $seed]);
            break;

        /* ---------------- Bestenliste ---------------- */
        case 'top':
            $diffs = $difficulty === '' ? array_keys(SIM_DIFFICULTIES) : [$difficulty];
            $out = [];
            foreach ($diffs as $d) {
                if (!isset(SIM_DIFFICULTIES[$d])) {
                    continue;
                }
                $stmt = $pdo->prepare(
                    'SELECT name, time_ms, created_at FROM scores
                     WHERE difficulty = ? ORDER BY time_ms ASC, created_at ASC LIMIT ?'
                );
                $stmt->execute([$d, LB_TOP_N]);
                $entries = [];
                foreach ($stmt->fetchAll() as $row) {
                    $entries[] = [
                        'name' => $row['name'],
                        'time_ms' => (int) $row['time_ms'],
                        'date' => date('d.m.Y', (int) $row['created_at']),
                    ];
                }
                $out[$d] = $entries;
            }
            lb_json(['ok' => true, 'boards' => $out]);
            break;

        /* ---------------- Score einreichen ---------------- */
        case 'submit':
            if ($_SERVER['REQUEST_METHOD'] !== 'POST') {
                lb_json(['ok' => false, 'message' => 'POST erwartet'], 405);
            }
            $body = json_decode(file_get_contents('php://input'), true);
            if (!is_array($body)) {
                lb_json(['ok' => false, 'message' => 'Ungültiger Body'], 400);
            }

            $diff = isset($body['difficulty']) ? (string) $body['difficulty'] : '';
            $seed = isset($body['seed']) ? (int) $body['seed'] : -1;
            $timeMs = isset($body['time_ms']) ? (int) $body['time_ms'] : -1;
            $actions = isset($body['actions']) && is_array($body['actions']) ? $body['actions'] : [];

            if (!isset(SIM_DIFFICULTIES[$diff])) {
                lb_json(['ok' => false, 'message' => 'Unbekannte Stufe'], 400);
            }
            if (count($actions) === 0 || count($actions) > LB_MAX_ACTIONS) {
                lb_json(['ok' => false, 'message' => 'Zugfolge leer oder zu lang'], 400);
            }

            /* --- Zugfolge canonicalisieren + Zeitprüfung --- */
            $clean = [];
            $prevT = null;
            $firstRevealT = null;
            foreach ($actions as $a) {
                if (!is_array($a) || count($a) !== 3) {
                    lb_json(['ok' => false, 'message' => 'Aktionen-Format ungültig'], 400);
                }
                list($i, $k, $t) = $a;
                $i = (int) $i;
                $t = (int) $t;
                if ($k !== 'r' && $k !== 'f' && $k !== 'c') {
                    lb_json(['ok' => false, 'message' => 'Aktionstyp ungültig'], 400);
                }
                if ($prevT !== null && $t < $prevT) {
                    lb_json(['ok' => false, 'message' => 'Zeitstempel nicht monoton'], 400);
                }
                if ($prevT !== null && $t - $prevT < LB_MIN_ACTION_GAP_MS) {
                    lb_json(['ok' => false, 'message' => 'Aktionen unrealistisch schnell'], 400);
                }
                if ($k === 'r' && $firstRevealT === null) {
                    $firstRevealT = $t;
                }
                $clean[] = [$i, $k, $t];
                $prevT = $t;
            }
            if ($firstRevealT === null) {
                lb_json(['ok' => false, 'message' => 'Kein Spielsieg dokumentiert'], 400);
            }
            $lastT = $prevT;
            $expected = $lastT - $firstRevealT;
            if (abs($timeMs - $expected) > LB_TIME_TOLERANCE_MS) {
                lb_json(['ok' => false, 'message' => 'Zeit passt nicht zur Zugfolge'], 400);
            }
            if ($timeMs < LB_MIN_TIME_MS[$diff] || $timeMs > LB_MAX_TIME_MS) {
                lb_json(['ok' => false, 'message' => 'Zeit unplausibel'], 400);
            }

            /* --- Rate-Limit pro IP --- */
            $ip = isset($_SERVER['REMOTE_ADDR']) ? $_SERVER['REMOTE_ADDR'] : 'unknown';
            $now = lb_now();
            $stmt = $pdo->prepare('SELECT last_submit, hour_start, hour_count FROM ratelimit WHERE ip = ?');
            $stmt->execute([$ip]);
            $rl = $stmt->fetch();
            if ($rl) {
                if ($now - (int) $rl['last_submit'] < LB_RATE_MIN_GAP) {
                    lb_json(['ok' => false, 'message' => 'Bitte warte einen Moment bis zum nächsten Eintrag'], 429);
                }
                $hourStart = (int) $rl['hour_start'];
                $hourCount = (int) $rl['hour_count'];
                if ($now - $hourStart >= 3600) {
                    $hourStart = $now;
                    $hourCount = 0;
                }
                if ($hourCount >= LB_RATE_MAX_PER_HOUR) {
                    lb_json(['ok' => false, 'message' => 'Zu viele Einträge in dieser Stunde'], 429);
                }
                $pdo->prepare('UPDATE ratelimit SET last_submit = ?, hour_start = ?, hour_count = ? WHERE ip = ?')
                    ->execute([$now, $hourStart, $hourCount + 1, $ip]);
            } else {
                $pdo->prepare('INSERT INTO ratelimit (ip, last_submit, hour_start, hour_count) VALUES (?, ?, ?, 1)')
                    ->execute([$ip, $now, $now]);
            }

            /* --- Seed prüfen + verbrauchen --- */
            $stmt = $pdo->prepare('SELECT difficulty, issued_at, used FROM seeds WHERE seed = ?');
            $stmt->execute([$seed]);
            $srow = $stmt->fetch();
            if (!$srow || (int) $srow['used'] === 1) {
                lb_json(['ok' => false, 'message' => 'Seed unbekannt oder bereits verwendet'], 400);
            }
            if ($srow['difficulty'] !== $diff) {
                lb_json(['ok' => false, 'message' => 'Seed passt nicht zur Stufe'], 400);
            }
            if ($now - (int) $srow['issued_at'] > LB_SEED_TTL) {
                lb_json(['ok' => false, 'message' => 'Seed abgelaufen – Runde neu starten'], 400);
            }
            $pdo->prepare('UPDATE seeds SET used = 1 WHERE seed = ?')->execute([$seed]);

            /* --- Replay nachsimulieren --- */
            $sim = sim_verify_replay($diff, $seed, $clean);
            if ($sim['result'] !== 'win') {
                $msg = $sim['result'] === 'lose'
                    ? 'Die Zugfolge gewinnt das Brett nicht'
                    : 'Ungültige Zugfolge';
                lb_json(['ok' => false, 'message' => $msg], 400);
            }

            /* --- Speichern (Duplikat-Sperre über UNIQUE-Hash) --- */
            $name = lb_sanitize_name(isset($body['name']) ? $body['name'] : '');
            $canonical = [];
            foreach ($clean as $a) {
                $canonical[] = implode(',', $a);
            }
            $hash = hash('sha256', $diff . '|' . $seed . '|' . implode(';', $canonical));
            try {
                $pdo->prepare(
                    'INSERT INTO scores (difficulty, name, time_ms, replay_hash, created_at) VALUES (?, ?, ?, ?, ?)'
                )->execute([$diff, $name, $timeMs, $hash, $now]);
            } catch (PDOException $e) {
                if (strpos($e->getMessage(), 'UNIQUE') !== false) {
                    lb_json(['ok' => false, 'message' => 'Diese Runde ist bereits eingetragen'], 409);
                }
                throw $e;
            }

            $stmt = $pdo->prepare(
                'SELECT COUNT(*) FROM scores WHERE difficulty = ? AND time_ms < ?'
            );
            $stmt->execute([$diff, $timeMs]);
            $rank = (int) $stmt->fetchColumn() + 1;

            lb_json(['ok' => true, 'message' => 'In der Rangliste eingetragen', 'rank' => $rank]);
            break;

        default:
            lb_json(['ok' => false, 'message' => 'Unbekannte Aktion'], 400);
    }
} catch (PDOException $e) {
    lb_json(['ok' => false, 'message' => 'Serverfehler'], 500);
}
