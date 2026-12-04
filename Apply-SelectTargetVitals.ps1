param(
    [string]$Path = (Join-Path $PSScriptRoot 'src\GameServer\Actor\Generics\Select.js')
)

$ErrorActionPreference = 'Stop'

if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) {
    throw "Select.js not found: $Path"
}

$fullPath = (Resolve-Path -LiteralPath $Path).Path
$content = [System.IO.File]::ReadAllText($fullPath)
$newline = if ($content.Contains("`r`n")) { "`r`n" } else { "`n" }
$startMarker = '// --- TARGET VITALS (FLOATING TITLE AND STATUS UPDATE) START ---'
$endMarker = '// --- TARGET VITALS (FLOATING TITLE AND STATUS UPDATE) END ---'

function Count-Text([string]$Text, [string]$Value) {
    return [System.Text.RegularExpressions.Regex]::Matches(
        $Text,
        [System.Text.RegularExpressions.Regex]::Escape($Value)
    ).Count
}

function Replace-ExactlyOnce([string]$Text, [string]$Old, [string]$New, [string]$Label) {
    $count = Count-Text $Text $Old
    if ($count -ne 1) {
        throw "Expected one compatible '$Label' location, found $count. No file was changed."
    }
    return $Text.Replace($Old, $New)
}

$hasStart = $content.Contains($startMarker)
$hasEnd = $content.Contains($endMarker)
if ($hasStart -or $hasEnd) {
    $alreadyApplied = $hasStart -and $hasEnd
    $alreadyApplied = $alreadyApplied -and (Count-Text $content 'startTargetVitalsLoop(session, actor, user, selectionOnly);') -eq 2
    $alreadyApplied = $alreadyApplied -and (Count-Text $content 'stopTargetVitalsLoop(session);') -eq 2
    if ($alreadyApplied) {
        Write-Output 'Target vitals patch is already applied; no changes made.'
        exit 0
    }
    throw 'A partial or different target-vitals patch was found. No file was changed.'
}

$hasExistingCalls = (Count-Text $content 'startTargetVitalsLoop(') -gt 0
$hasExistingCalls = $hasExistingCalls -or (Count-Text $content 'stopTargetVitalsLoop(') -gt 0
if ($hasExistingCalls) {
    throw 'Target-vitals calls exist without the expected patch markers. No file was changed.'
}

$helpers = @'
// --- TARGET VITALS (FLOATING TITLE AND STATUS UPDATE) START ---
const targetVitalsState = new WeakMap();

function restoreTargetTitle(session, targetActor) {
    if (!session?.dataSendToMe || !targetActor || typeof ServerResponse.charInfo !== 'function') return;
    try {
        session.dataSendToMe(ServerResponse.charInfo(targetActor));
    } catch (_) {}
}

function stopTargetVitalsLoop(session, restoreActor = null) {
    if (!session) return;
    const prev = targetVitalsState.get(session);
    if (prev) {
        if (prev.timer) clearInterval(prev.timer);
        targetVitalsState.delete(session);
        const actorToRestore = restoreActor || prev.targetActor;
        if (actorToRestore) restoreTargetTitle(session, actorToRestore);
        return;
    }
    if (restoreActor) restoreTargetTitle(session, restoreActor);
}

function toPercent(current, max) {
    const c = Number(current ?? 0);
    const m = Number(max ?? 0);
    if (!Number.isFinite(c) || !Number.isFinite(m) || m <= 0) return 0;
    return Math.max(0, Math.min(100, Math.round((c / m) * 100)));
}

function formatTargetFloatingTitle(targetActor) {
    const hpPct = toPercent(targetActor?.fetchHp?.(), targetActor?.fetchMaxHp?.());
    const maxCp = Number(targetActor?.fetchMaxCp?.() ?? 0);
    if (maxCp > 0) {
        const cpPct = toPercent(targetActor?.fetchCp?.(), maxCp);
        return `HP ${hpPct}% | CP ${cpPct}%`;
    }
    return `HP ${hpPct}%`;
}

function emitTargetFloatingTitle(session, targetActor, stateObj = null, force = false) {
    if (!session?.dataSendToMe || !targetActor || typeof ServerResponse.charInfo !== 'function') return false;
    const titleText = formatTargetFloatingTitle(targetActor);
    const now = Date.now();
    const keepAliveExpired = !stateObj || !stateObj.lastSentAt || (now - stateObj.lastSentAt) >= 1000;
    if (!force && stateObj && stateObj.lastTitle === titleText && !keepAliveExpired) {
        return false;
    }
    session.dataSendToMe(ServerResponse.charInfo(targetActor, titleText));
    if (stateObj) {
        stateObj.lastTitle = titleText;
        stateObj.lastSentAt = now;
    }
    return true;
}

function targetVitalsSnapshot(targetActor) {
    return [
        targetActor.fetchHp(),
        targetActor.fetchMaxHp(),
        targetActor.fetchMp(),
        targetActor.fetchMaxMp(),
        targetActor.fetchCp?.() || 0,
        targetActor.fetchMaxCp?.() || 0
    ].map(value => Number(value) || 0);
}

function emitTargetVitalsUpdate(session, targetActor, stateObj, force = false) {
    if (!session?.dataSendToMe || !targetActor
        || typeof targetActor.fetchHp !== 'function'
        || typeof targetActor.fetchMaxHp !== 'function'
        || typeof targetActor.fetchMp !== 'function'
        || typeof targetActor.fetchMaxMp !== 'function') return false;
    const snapshot = targetVitalsSnapshot(targetActor);
    if (!force && stateObj.lastVitals
        && snapshot.every((value, index) => value === stateObj.lastVitals[index])) return false;

    session.dataSendToMe(invoke('GameServer/Actor/Actor').vitalsPacket(targetActor));
    stateObj.lastVitals = snapshot;
    return true;
}

function startTargetVitalsLoop(session, actor, targetActor, selectionOnly = false) {
    const prev = targetVitalsState.get(session);
    const prevActor = (prev && prev.targetActor !== targetActor) ? prev.targetActor : null;
    stopTargetVitalsLoop(session, prevActor);

    if (selectionOnly || !session?.dataSendToMe || !actor || !targetActor) return;
    if (Number(actor.fetchId?.() ?? 0) === Number(targetActor.fetchId?.() ?? 0)) return;

    const targetId = Number(targetActor.fetchId?.() ?? 0);
    if (!targetId) return;

    const stateObj = { timer: null, targetActor, lastTitle: null, lastSentAt: 0, lastVitals: null };
    emitTargetFloatingTitle(session, targetActor, stateObj, true);
    emitTargetVitalsUpdate(session, targetActor, stateObj, true);

    const timer = setInterval(() => {
        try {
            if (!session?.actor || session.actor !== actor || !session?.dataSendToMe) {
                stopTargetVitalsLoop(session, targetActor);
                return;
            }
            if (Number(actor.fetchDestId?.() ?? 0) !== targetId) {
                stopTargetVitalsLoop(session, targetActor);
                return;
            }
            if (targetActor?.state?.fetchDead?.()) {
                stopTargetVitalsLoop(session, targetActor);
                emitTargetVitalsUpdate(session, targetActor, stateObj, true);
                return;
            }
            const titleUpdated = emitTargetFloatingTitle(session, targetActor, stateObj, false);
            emitTargetVitalsUpdate(session, targetActor, stateObj, titleUpdated);
        } catch (error) {
            stopTargetVitalsLoop(session, targetActor);
            utils.infoWarn('Select', 'target vitals update failed: %s', error?.message || error);
        }
    }, 250);

    if (typeof timer.unref === 'function') timer.unref();
    stateObj.timer = timer;
    targetVitalsState.set(session, stateObj);
}
// --- TARGET VITALS (FLOATING TITLE AND STATUS UPDATE) END ---
'@
$helpers = $helpers.Replace("`r`n", "`n").Replace("`r", "`n").Replace("`n", $newline)

$selectAnchor = 'function select(session, actor, data) {'
$content = Replace-ExactlyOnce $content $selectAnchor ($helpers + $newline + $newline + $selectAnchor) 'select function'

$selfOld = '    if (actor.fetchId() === data.id) { // Click on self' + $newline +
    '        actor.setDestId(actor.fetchId());'
$selfNew = '    if (actor.fetchId() === data.id) { // Click on self' + $newline +
    '        stopTargetVitalsLoop(session);' + $newline +
    '        actor.setDestId(actor.fetchId());'
$content = Replace-ExactlyOnce $content $selfOld $selfNew 'self-selection branch'

$botOld = '            actor.setDestId(user.fetchId());' + $newline +
    '            session.dataSendToMe(ServerResponse.destSelected(actor.fetchDestId()));' + $newline +
    '            session.dataSendToMe(ServerResponse.relationChanged(user));' + $newline +
    '            return;'
$botNew = '            actor.setDestId(user.fetchId());' + $newline +
    '            session.dataSendToMe(ServerResponse.destSelected(actor.fetchDestId()));' + $newline +
    '            session.dataSendToMe(ServerResponse.relationChanged(user));' + $newline +
    '            startTargetVitalsLoop(session, actor, user, selectionOnly);' + $newline +
    '            return;'
$content = Replace-ExactlyOnce $content $botOld $botNew 'bot first-click branch'

$npcOld = '        if (npc.fetchId() !== actor.fetchDestId()) { // First click on a Creature' + $newline +
    '            actor.setDestId(npc.fetchId());'
$npcNew = '        if (npc.fetchId() !== actor.fetchDestId()) { // First click on a Creature' + $newline +
    '            stopTargetVitalsLoop(session);' + $newline +
    '            actor.setDestId(npc.fetchId());'
$content = Replace-ExactlyOnce $content $npcOld $npcNew 'creature first-click branch'

$playerOld = '                    actor.setDestId(user.fetchId());' + $newline +
    '                    session.dataSendToMe(ServerResponse.destSelected(actor.fetchDestId()));' + $newline +
    '                    session.dataSendToMe(ServerResponse.relationChanged(user));'
$playerNew = '                    actor.setDestId(user.fetchId());' + $newline +
    '                    session.dataSendToMe(ServerResponse.destSelected(actor.fetchDestId()));' + $newline +
    '                    session.dataSendToMe(ServerResponse.relationChanged(user));' + $newline +
    '                    startTargetVitalsLoop(session, actor, user, selectionOnly);'
$content = Replace-ExactlyOnce $content $playerOld $playerNew 'player first-click branch'

$originalBytes = [System.IO.File]::ReadAllBytes($fullPath)
$hasUtf8Bom = $originalBytes.Length -ge 3 -and $originalBytes[0] -eq 0xEF -and $originalBytes[1] -eq 0xBB -and $originalBytes[2] -eq 0xBF
$hasUtf16LeBom = $originalBytes.Length -ge 2 -and $originalBytes[0] -eq 0xFF -and $originalBytes[1] -eq 0xFE
$hasUtf16BeBom = $originalBytes.Length -ge 2 -and $originalBytes[0] -eq 0xFE -and $originalBytes[1] -eq 0xFF
if ($hasUtf16LeBom) {
    $encoding = [System.Text.UnicodeEncoding]::new($false, $true)
} elseif ($hasUtf16BeBom) {
    $encoding = [System.Text.UnicodeEncoding]::new($true, $true)
} elseif ($hasUtf8Bom) {
    $encoding = [System.Text.UTF8Encoding]::new($true)
} else {
    $encoding = [System.Text.UTF8Encoding]::new($false)
}

$backupPath = "$fullPath.bak.$(Get-Date -Format 'yyyyMMdd-HHmmssfff')"
Copy-Item -LiteralPath $fullPath -Destination $backupPath
[System.IO.File]::WriteAllText($fullPath, $content, $encoding)

if ([System.IO.File]::ReadAllText($fullPath) -cne $content) {
    throw "Post-write verification failed. Original backup: $backupPath"
}

Write-Output "Target vitals patch applied. Backup: $backupPath"
