<?php
/**
 * Minesweeper – Reiner Spiel-Simulator für die Replay-Verifikation.
 *
 * Spiegelt die Logik aus game.js bit-identisch wider:
 * gleiches PRNG (mulberry32, 32-Bit-Semantik), gleiches Minen-Placement,
 * gleiche Reveal-/Flag-/Chord-Regeln. Wird von leaderboard.php eingebunden
 * und ist zusätzlich per CLI testbar (`php sim.php hash <seed> <firstClick>
 * <rows> <cols> <mines>`), um gegen die JS-Implementation zu verifizieren.
 *
 * Kompatibilität: PHP >= 7.4
 */

const SIM_DIFFICULTIES = [
    'beginner'     => [9, 9, 10],
    'intermediate' => [16, 16, 40],
    'expert'       => [30, 16, 99],
];

/* ------------------------------------------------------------------ */
/* PRNG: mulberry32 – 32-Bit-Emulierung, identisch zu game.js          */
/* ------------------------------------------------------------------ */

/** Entspricht Math.imul (niedere 32 Bit des Produkts, unsigned view). */
function sim_imul($x, $y)
{
    $x &= 0xFFFFFFFF;
    $y &= 0xFFFFFFFF;
    $yLo = $y & 0xFFFF;
    $yHi = ($y >> 16) & 0xFFFF;
    // (x*y) mod 2^32 = ((x*yLo) mod 2^32 + ((x*yHi) mod 2^16) * 2^16) mod 2^32
    return ((($x * $yLo) & 0xFFFFFFFF) + ((($x * $yHi) & 0xFFFF) << 16)) & 0xFFFFFFFF;
}

/** Ein mulberry32-Schritt; liefert float in [0, 1). */
function sim_rand_step(&$state)
{
    $state = ($state + 0x6D2B79F5) & 0xFFFFFFFF;
    $a = $state;
    $t = sim_imul($a ^ ($a >> 15), 1 | $a);
    $u = sim_imul(($t ^ ($t >> 7)) & 0xFFFFFFFF, (61 | $t) & 0xFFFFFFFF);
    $w = ($t + $u) & 0xFFFFFFFF;
    $t = ($w ^ $t) & 0xFFFFFFFF;
    return (($t ^ ($t >> 14)) & 0xFFFFFFFF) / 4294967296;
}

/* ------------------------------------------------------------------ */
/* Brett-Erzeugung (First-Click-Safety + partieller Fisher-Yates)      */
/* ------------------------------------------------------------------ */

/** Nachbar-Indizes je Zelle (Zeilen-/Spaltenordnung wie in game.js). */
function sim_neighbors($i, $cols, $rows)
{
    $r = intdiv($i, $cols);
    $c = $i % $cols;
    $out = [];
    for ($dr = -1; $dr <= 1; $dr++) {
        for ($dc = -1; $dc <= 1; $dc++) {
            if ($dr === 0 && $dc === 0) {
                continue;
            }
            $nr = $r + $dr;
            $nc = $c + $dc;
            if ($nr >= 0 && $nr < $rows && $nc >= 0 && $nc < $cols) {
                $out[] = $nr * $cols + $nc;
            }
        }
    }
    return $out;
}

/**
 * Minen-Placement exakt wie placeMines() in game.js.
 * Liefert aufsteigend sortierte Indizes der Minen.
 */
function sim_mine_indices($seed, $firstClick, $cols, $rows, $mines)
{
    $total = $cols * $rows;
    $safe = [$firstClick];
    foreach (sim_neighbors($firstClick, $cols, $rows) as $n) {
        $safe[] = $n;
    }
    $safe = array_unique($safe);

    $candidates = [];
    for ($i = 0; $i < $total; $i++) {
        if (!in_array($i, $safe, true)) {
            $candidates[] = $i;
        }
    }

    $state = $seed & 0xFFFFFFFF;
    $count = count($candidates);
    $minesIdx = [];
    for ($n = 0; $n < $mines; $n++) {
        $rand = sim_rand_step($state);
        $j = $n + floor($rand * ($count - $n));
        $tmp = $candidates[$n];
        $candidates[$n] = $candidates[$j];
        $candidates[$j] = $tmp;
        $minesIdx[] = $candidates[$n];
    }
    sort($minesIdx);
    return $minesIdx;
}

/** Nachbar-Zahlen wie computeAdj() in game.js. */
function sim_adjacency($mineSet, $cols, $rows)
{
    $total = $cols * $rows;
    $adj = array_fill(0, $total, 0);
    foreach ($mineSet as $m) {
        foreach (sim_neighbors($m, $cols, $rows) as $n) {
            $adj[$n]++;
        }
    }
    return $adj;
}

/** Hash der Minen-Set-Zeichenkette (für den Cross-Check JS ↔ PHP). */
function sim_board_hash($seed, $firstClick, $cols, $rows, $mines)
{
    return hash('sha256', implode(',', sim_mine_indices($seed, $firstClick, $cols, $rows, $mines)));
}

/* ------------------------------------------------------------------ */
/* Replay-Simulation                                                    */
/* ------------------------------------------------------------------ */

/**
 * Spielt eine Zugfolge gegen das aus (seed, firstClick) erzeugte Brett.
 * Regeln wie in game.js: Flaggt-Bremse beim Flood-Fill, Chord-Regeln,
 * Sieg = alle Nicht-Minen aufgedeckt.
 *
 * Rückgabe: ['result' => 'win'|'lose', 'revealed' => int, 'totalNonMine' => int]
 */
function sim_verify_replay($difficulty, $seed, $actions)
{
    if (!isset(SIM_DIFFICULTIES[$difficulty])) {
        return ['result' => 'invalid', 'message' => 'Unbekannte Stufe'];
    }
    list($cols, $rows, $mines) = SIM_DIFFICULTIES[$difficulty];
    $total = $cols * $rows;

    // firstClick ergibt sich aus der ersten Reveal-Aktion:
    $firstClick = null;
    foreach ($actions as $a) {
        if ($a[1] === 'r') {
            $firstClick = (int) $a[0];
            break;
        }
    }
    if ($firstClick === null || $firstClick < 0 || $firstClick >= $total) {
        return ['result' => 'invalid', 'message' => 'Keine gültige Reveal-Aktion'];
    }
    $mineSet = sim_mine_indices($seed, $firstClick, $cols, $rows, $mines);
    $mineMap = array_fill_keys($mineSet, true);
    $adj = sim_adjacency($mineSet, $cols, $rows);

    $revealed = array_fill(0, $total, false);
    $flagged = array_fill(0, $total, false);
    $revealedCount = 0;
    $result = 'lose'; // Fortsetzung ohne Sieg := nicht verifiziert
    $finished = false;
    $lostAt = null;

    foreach ($actions as $a) {
        if ($finished) {
            break; // Nach Sieg werden weitere Aktionen ignoriert (wie im Client)
        }
        $i = (int) $a[0];
        $k = $a[1];
        if ($i < 0 || $i >= $total || ($k !== 'r' && $k !== 'f' && $k !== 'c')) {
            return ['result' => 'invalid', 'message' => 'Ungültige Aktion'];
        }

        if ($k === 'f') {
            if ($revealed[$i]) {
                continue;
            }
            $flagged[$i] = !$flagged[$i];
            continue;
        }

        if ($k === 'r') {
            if ($flagged[$i] || $revealed[$i]) {
                continue;
            }
            if (isset($mineMap[$i])) {
                $result = 'lose';
                $lostAt = $i;
                $finished = true;
                continue;
            }
            // Flood-Fill (BFS), wie floodReveal() in game.js
            $queue = [$i];
            $seen = [$i => true];
            while ($queue) {
                $cur = array_shift($queue);
                if ($revealed[$cur] || $flagged[$cur]) {
                    continue;
                }
                $revealed[$cur] = true;
                $revealedCount++;
                if ($adj[$cur] === 0) {
                    foreach (sim_neighbors($cur, $cols, $rows) as $n) {
                        if (!isset($seen[$n])) {
                            $seen[$n] = true;
                            $queue[] = $n;
                        }
                    }
                }
            }
            if ($revealedCount === $total - $mines) {
                $result = 'win';
                $finished = true;
            }
            continue;
        }

        if ($k === 'c') {
            if (!$revealed[$i] || $adj[$i] === 0) {
                continue;
            }
            $targets = [];
            $flaggedNeighbors = 0;
            foreach (sim_neighbors($i, $cols, $rows) as $n) {
                if ($flagged[$n]) {
                    $flaggedNeighbors++;
                } elseif (!$revealed[$n]) {
                    $targets[] = $n;
                }
            }
            if (!$targets || $flaggedNeighbors !== $adj[$i]) {
                continue; // Ablehnung wie im Client (deny-Puls)
            }
            foreach ($targets as $n) {
                if (isset($mineMap[$n])) {
                    $result = 'lose';
                    $finished = true;
                    break;
                }
            }
            if ($finished) {
                continue;
            }
            foreach ($targets as $n) {
                if (!$revealed[$n]) {
                    $revealed[$n] = true;
                    $revealedCount++;
                }
            }
            if ($revealedCount === $total - $mines) {
                $result = 'win';
                $finished = true;
            }
        }
    }

    return [
        'result' => $result,
        'lostAt' => $lostAt,
        'firstClick' => $firstClick,
        'revealed' => $revealedCount,
        'totalNonMine' => $total - $mines,
    ];
}

/* ------------------------------------------------------------------ */
/* CLI-Testmodus: Cross-Check gegen die JS-Implementation              */
/* ------------------------------------------------------------------ */

if (PHP_SAPI === 'cli' && isset($argv[1]) && $argv[1] === 'hash') {
    // php sim.php hash <seed> <firstClick> <rows> <cols> <mines>
    if (!isset($argv[2], $argv[3], $argv[4], $argv[5], $argv[6])) {
        fwrite(STDERR, "Usage: php sim.php hash <seed> <firstClick> <rows> <cols> <mines>\n");
        exit(2);
    }
    echo sim_board_hash((int) $argv[2], (int) $argv[3], (int) $argv[5], (int) $argv[4], (int) $argv[6]), "\n";
    exit(0);
}

if (PHP_SAPI === 'cli' && isset($argv[1]) && $argv[1] === 'mines') {
    // php sim.php mines <seed> <firstClick> <rows> <cols> <mines>  → JSON-Array
    echo json_encode(sim_mine_indices((int) $argv[2], (int) $argv[3], (int) $argv[5], (int) $argv[4], (int) $argv[6])), "\n";
    exit(0);
}

if (PHP_SAPI === 'cli' && isset($argv[1]) && $argv[1] === 'adj') {
    // php sim.php adj <seed> <firstClick> <rows> <cols> <mines>  → JSON-Array
    $cols = (int) $argv[5];
    $rows = (int) $argv[4];
    $mines = (int) $argv[6];
    $mineSet = sim_mine_indices((int) $argv[2], (int) $argv[3], $cols, $rows, $mines);
    echo json_encode(sim_adjacency($mineSet, $cols, $rows)), "\n";
    exit(0);
}

if (PHP_SAPI === 'cli' && isset($argv[1]) && $argv[1] === 'replay') {
    // php sim.php replay <file.json>  → JSON {seed, actions:[[i,k,t],...]}
    $data = json_decode(file_get_contents($argv[2]), true);
    echo json_encode(sim_verify_replay('beginner', (int) $data['seed'], $data['actions'])), "\n";
    exit(0);
}
