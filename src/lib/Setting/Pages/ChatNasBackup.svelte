<script lang="ts">
    // RisuBard 2026-12-07 「대화 NAS 백업」 (transfer-sync): one button puts every chat (with memory/Wiki and save slots) on the NAS;
    // any device lists the NAS backups and receives the one it picks. Shown in Settings > Backup through TransferPanel.
    import { onMount } from 'svelte'
    import ShButton from 'src/lib/UI/GUI/ShButton.svelte'
    import ShSelect from 'src/lib/UI/GUI/ShSelect.svelte'
    import OptionInput from 'src/lib/UI/GUI/OptionInput.svelte'
    import { alertConfirm } from 'src/ts/alert'
    import { DBState } from 'src/ts/stores.svelte'
    import { transferBusy } from 'src/ts/transfer-sync/transferState'
    import { listChatBackups, chatRestorePoints, uploadChatBackup, receiveChatBackup, revertChatBackup, removeChatBackup, removeChatRestorePoint, chatBackupProgress,
        heldChatBackups, resumeChatBackup, setAsideChatBackup, heldLabel,
        chatBackupLabel, chatBackupUploadText, restorePointLabel, chatBackupResultText, chatBackupProgressText, type ChatBackupEntry, type ChatBackupCharacter, type ChatRestorePoint, type HeldChatBackup } from 'src/ts/transfer-sync/chatBackup'

    let backups = $state<ChatBackupEntry[] | null>(null)
    let points = $state<ChatRestorePoint[]>([])
    let held = $state<HeldChatBackup[]>([])
    let working = $state(false)
    let status = $state('')
    let progress = $state<string | null>(null)
    /** 2026-12-11 (ver8): per NAS backup, the character of this device each backup character's chats go to ('' = 받지 않음), as the user
     *  picked it; absent = the server's suggestion (the same chaId, the same card, or the only character of that name), else 받지 않음. */
    let picked = $state<Record<string, Record<string, string>>>({})
    const localCharacters = $derived((DBState.db?.characters ?? []).filter((c: any) => typeof c?.chaId === 'string').map((c: any) => ({ chaId: c.chaId as string, name: String(c.name ?? '') })))
    const localIds = $derived(new Set(localCharacters.map(c => c.chaId)))

    async function run(label: string, work: () => Promise<string | void>) {
        if (working) return
        working = true; status = label; progress = null
        let polling = true
        void (async () => { while (polling) { try { const text = chatBackupProgressText(await chatBackupProgress()); if (polling) progress = text } catch { /* display only */ } await new Promise(r => setTimeout(r, 700)) } })()
        try { const text = await work(); status = typeof text === 'string' ? text : '' } catch (error) { status = String(error) }
        finally { polling = false; progress = null; working = false }
    }
    const reloadLocal = async () => { held = await heldChatBackups(); points = await chatRestorePoints() }
    const reload = async () => { await reloadLocal(); backups = await listChatBackups() }
    const refresh = () => run('NAS의 대화 백업 목록을 읽는 중…', async () => { await reload(); return backups?.length ? `NAS 대화 백업 ${backups.length}개` : 'NAS에 대화 백업이 아직 없어요.' })
    // ver9 (Codex R3): the upload result (what was cleaned up) stays on screen even when reading the list again fails afterwards.
    const upload = () => run('모든 대화를 NAS에 올리는 중…', async () => {
        const text = chatBackupUploadText(await uploadChatBackup())
        try { await reload() } catch (error) { return `${text}\n목록을 새로 고치지 못했어요(「목록 새로 고침」으로 다시 읽어 주세요): ${String(error)}` }
        return text
    })
    /** Codex R1: the server's suggestion is checked against this device's characters as they are now (a card added or renamed after the
     *  list was read): a same-name suggestion stands only while that name is still on exactly that one character. */
    function suggested(c: ChatBackupCharacter): string {
        if (localIds.has(c.chaId)) return c.chaId
        const to = c.match?.target
        if (!to || !localIds.has(to)) return ''
        if (c.match?.by !== 'name') return to
        const named = localCharacters.filter(x => x.name.trim() === c.name.trim())
        return named.length === 1 && named[0].chaId === to ? to : ''
    }
    const targetOf = (entry: ChatBackupEntry, c: ChatBackupCharacter) => { const own = picked[entry.name]?.[c.chaId]; return own !== undefined && (own === '' || localIds.has(own)) ? own : suggested(c) }
    function choose(entry: ChatBackupEntry, chaId: string, value: string) { picked = { ...picked, [entry.name]: { ...(picked[entry.name] ?? {}), [chaId]: value } } }
    const localName = (id: string) => { const c = localCharacters.find(x => x.chaId === id); return c ? optionLabel(c) : id } // Codex R3: told apart like the choices
    /** Two characters of one name here are told apart by the start of their id. */
    const optionLabel = (c: { chaId: string; name: string }) => localCharacters.filter(x => x.name.trim() === c.name.trim()).length > 1 ? `${c.name || c.chaId} (${c.chaId.slice(0, 8)})` : (c.name || c.chaId)
    function matchHint(entry: ChatBackupEntry, c: ChatBackupCharacter): string {
        const to = targetOf(entry, c)
        if (!to) return (c.match?.candidates.length ?? 0) > 1 ? `같은 이름의 캐릭터가 이 기기에 ${c.match!.candidates.length}개라 받을 캐릭터를 골라 주세요` : '이 기기에 같은 캐릭터가 없어요. 받을 캐릭터를 고르면 그 캐릭터의 대화로 받아요'
        if (to === c.chaId) return '같은 캐릭터'
        if (picked[entry.name]?.[c.chaId] !== undefined) return '고른 캐릭터의 대화로 받아요'
        return c.match?.by === 'card' ? '같은 카드(보내기로 받은 캐릭터)의 대화로 받아요' : '같은 이름의 캐릭터를 골라 뒀어요(카드를 따로 가져와 id가 달라요)'
    }
    async function receive(entry: ChatBackupEntry) {
        const characters = entry.characters ?? []
        const targets = Object.fromEntries(characters.map(c => [c.chaId, targetOf(entry, c) || null]))
        if (!Object.values(targets).some(Boolean)) { status = '받을 캐릭터를 하나 이상 골라 주세요.'; return }
        const moved = characters.filter(c => targets[c.chaId] && targets[c.chaId] !== c.chaId), left = characters.filter(c => !targets[c.chaId])
        if (!await alertConfirm(`「${chatBackupLabel(entry)}」을 이 기기로 받을까요?\n`
            + (moved.length ? `다른 캐릭터로 받기: ${moved.map(c => `${c.name || c.chaId} → ${localName(targets[c.chaId]!)}`).join(', ')}\n` : '')
            + (left.length ? `받지 않음: ${left.map(c => c.name || c.chaId).join(', ')}\n` : '')
            + `고른 캐릭터에 같은 대화가 있으면 NAS 판으로 바뀌고, 지금 판(대화·기억·위키·저장 슬롯)은 이 기기의 「받기 전 백업」에 남아 되돌릴 수 있어요. NAS 백업에 없는 이 기기의 대화는 그대로 둬요.`)) return
        await run('NAS 백업을 받는 중…', async () => { const outcome = await receiveChatBackup(entry.name, targets); await reload(); return chatBackupResultText(outcome) })
    }
    async function revert(point: ChatRestorePoint) {
        if (!await alertConfirm(`「${restorePointLabel(point)}」으로 되돌릴까요?\n그때 바뀐 대화 ${point.replaced}개가 받기 전 판(기억·위키·저장 슬롯 포함)으로 돌아가요. 지금 판도 「받기 전 백업」에 새로 남아요. 받기로 추가된 대화는 그대로 남아요.`)) return
        await run('받기 전 판으로 되돌리는 중…', async () => { const outcome = await revertChatBackup(point.id); await reload(); return chatBackupResultText(outcome).replace('받기 완료', '되돌리기 완료') })
    }
    async function removeRemote(entry: ChatBackupEntry) {
        if (!await alertConfirm(`NAS에서 「${chatBackupLabel(entry)}」을 지울까요?\n이 기기와 다른 기기의 대화는 그대로예요. 지운 백업 파일은 되살릴 수 없어요.`)) return
        await run('NAS 백업을 지우는 중…', async () => { await removeChatBackup(entry.name); await reload(); return 'NAS에서 지웠어요.' })
    }
    async function removePoint(point: ChatRestorePoint) {
        if (!await alertConfirm(`이 기기의 「받기 전 백업」 「${restorePointLabel(point)}」을 지울까요?\n지우면 그 받기를 되돌릴 수 없어요. 지금 대화는 그대로예요.`)) return
        await run('받기 전 백업을 지우는 중…', async () => { await removeChatRestorePoint(point.id); await reload(); return '받기 전 백업을 지웠어요.' })
    }
    async function resumeHeld(item: HeldChatBackup) {
        await run('받기를 이어서 마무리하는 중…', async () => {
            const result = await resumeChatBackup(item.transaction); await reload()
            return result.state === 'applied' ? '이어서 마무리했어요.' : result.state === 'rolled-back' ? '저장되지 않은 받기라 정리했어요. 이 기기의 자료는 바뀌지 않았어요.' : `마무리 상태: ${result.state}`
        })
    }
    async function setAside(item: HeldChatBackup) {
        if (!await alertConfirm(`「${heldLabel(item)}」을 마무리하지 않고 정리할까요?\n지금 저장된 대화와 기억은 그대로 두고 다시 동기화할 수 있어요. 원래 판은 「받기 전 백업」에 남아 되돌릴 수 있어요(이미 옮겨진 것까지).`)) return
        await run('마무리하지 않고 정리하는 중…', async () => { await setAsideChatBackup(item.transaction); await reload(); return '정리했어요. 다시 동기화할 수 있어요.' })
    }
    onMount(() => { void run('이 기기의 복구 기록을 읽는 중…', reloadLocal) })
</script>

<fieldset class="chat-nas-backup" disabled={working || $transferBusy} aria-label="대화 NAS 백업">
    <legend>대화 NAS 백업</legend>
    <p>모든 캐릭터의 모든 대화를 기억·위키·저장 슬롯과 함께 NAS에 파일 하나로 올리고, PC·태블릿·스마트폰에서 골라 받아요. 카드·카드 그림·모듈·플러그인·설정·에셋메이드 그림은 넣지 않아요. 위의 자동 동기화와는 따로 움직이고, NAS 연결 설정은 같이 써요.</p>
    <p>올리면 이 기기의 예전 백업은 지워지고 최신 하나만 남아요. NAS의 백업을 보려면 「목록 새로 고침」을 눌러 주세요.</p>
    <div class="actions">
        <ShButton onclick={upload}>대화 NAS에 올리기</ShButton>
        <ShButton variant="outline" onclick={refresh}>목록 새로 고침</ShButton>
    </div>
    {#if working || status}<p class="status" role="status" aria-live="polite">{status}{#if progress} · {progress}{/if}</p>{/if}
    {#if held.length}
        <div class="backup held" role="alert">
            <strong>마무리하지 못한 받기 {held.length}개</strong>
            {#if held.some(item => item.phase === 'saving' || item.phase === 'committed')}<p class="hint">이 받기를 마무리하거나 정리할 때까지 동기화의 올리기·받기를 미뤄요. 원래 대화와 기억은 「받기 전 백업」에 있어요.</p>{:else}<p class="hint">저장하기 전에 멈춘 받기예요. 동기화는 막지 않아요. 정리하면 이 기기에 바뀐 것 없이 끝나요.</p>{/if}
            {#each held as item (item.transaction)}
                <span>{heldLabel(item)}</span>
                <div class="actions">
                    <ShButton onclick={() => resumeHeld(item)}>이어서 마무리</ShButton>
                    <ShButton variant="outline" onclick={() => setAside(item)}>마무리하지 않고 정리</ShButton>
                </div>
            {/each}
        </div>
    {/if}
    {#if backups}
        {#if !backups.length}<p class="hint">NAS에 대화 백업이 아직 없어요.</p>{/if}
        {#each backups as entry (entry.name)}
            <div class="backup" data-chat-backup={entry.name}>
                <strong>{chatBackupLabel(entry)}</strong>
                {#if !entry.damaged}
                    <!-- ver8: one choice per backup character; open when any of them is not this device's same character. -->
                    <details open={(entry.characters ?? []).some(c => targetOf(entry, c) !== c.chaId)}>
                        <summary>받을 캐릭터 고르기 (기본: 이 기기의 같은 캐릭터)</summary>
                        {#each entry.characters ?? [] as character (character.chaId)}
                            <div class="pick" data-backup-character={character.chaId}>
                                <span>{character.name || character.chaId} · 대화 {character.chats} →</span>
                                <ShSelect size="sm" value={targetOf(entry, character)} ariaLabel={`${character.name || character.chaId}의 대화를 받을 이 기기의 캐릭터`}
                                    onchange={(event) => choose(entry, character.chaId, event.currentTarget.value)}>
                                    <OptionInput value="">받지 않음</OptionInput>
                                    {#each localCharacters as local (local.chaId)}<OptionInput value={local.chaId}>{optionLabel(local)}</OptionInput>{/each}
                                </ShSelect>
                                <span class="hint">{matchHint(entry, character)}</span>
                            </div>
                        {/each}
                    </details>
                {/if}
                <div class="actions">
                    {#if !entry.damaged}<ShButton onclick={() => receive(entry)}>이 기기로 받기</ShButton>{/if}
                    <ShButton variant="outline" onclick={() => removeRemote(entry)}>NAS에서 지우기</ShButton>
                </div>
            </div>
        {/each}
    {/if}
    {#if points.length}
        <details class="restore-points">
            <summary>받기 전 백업 (이 기기) · {points.length}개</summary>
            <p class="hint">받기로 바뀐 대화의 원래 판(대화·기억·위키·저장 슬롯)이에요. 되돌리면 그 대화들이 원래 판으로 돌아가고, 되돌리기 전 판도 다시 남아요. 받기로 새로 추가된 대화는 그대로 남아요.</p>
            {#each points as point (point.id)}
                <div class="backup">
                    <span>{restorePointLabel(point)}</span>
                    <div class="actions">
                        {#if (point.state === 'applied' || point.state === 'abandoned') && point.replaced}<ShButton variant="outline" onclick={() => revert(point)}>되돌리기</ShButton>{/if}
                        <ShButton variant="outline" onclick={() => removePoint(point)}>지우기</ShButton>
                    </div>
                </div>
            {/each}
        </details>
    {/if}
</fieldset>

<style>
    fieldset { border: 1px solid var(--color-darkborderc); border-radius: var(--risu-radius-lg, .5rem); padding: 1rem; display: flex; flex-wrap: wrap; gap: .75rem; min-width: 0; }
    fieldset > p, fieldset > details, .backup { width: 100%; }
    .actions { display: flex; flex-wrap: wrap; gap: .5rem; }
    .backup { display: grid; gap: .5rem; padding: .75rem 1rem; border-radius: var(--risu-radius-lg, .5rem); border: 1px solid var(--color-darkborderc); }
    .pick { display: flex; align-items: center; flex-wrap: wrap; gap: .5rem; margin-block: .25rem; }
    details > summary { cursor: pointer; }
    .status { white-space: pre-line; }
    .hint { opacity: .8; font-size: .9em; }
    p, strong, span { overflow-wrap: anywhere; }
</style>
