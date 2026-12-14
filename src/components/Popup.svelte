<script lang="ts">
  import { onMount } from 'svelte';
  import type { NostrCard, Status } from '../types.ts';
  import { api, notice, send } from '../ui.ts';
  import { captureNetwork } from '../social.ts';
  import { siteName, siteState, type TabReport } from '../site-status.ts';
  import { summarizeSitePermissions, type SitePermissionSummary } from '../signer-storage.ts';
  import ProfileCard from './Profile.svelte';
  import NostrCardView from './NostrCard.svelte';
  import { profileHandle } from '../x.ts';

  let status = $state<Status>();
  let site = $state<ReturnType<typeof captureNetwork>>();
  // What the settings cannot tell about this tab, such as posts on its page that stay out of the backup.
  let reported = $state<TabReport>();
  let card = $state<NostrCard | null>(null);
  let looked = false;
  let balance = $state<number>();
  interface SiteAccess {
    origin: string;
    host: string;
    summary: SitePermissionSummary;
    hasRules: boolean;
    hasSessionLogin: boolean;
  }
  let siteAccess = $state<SiteAccess>();
  let updatingSite = $state(false);
  const walletOwner = $derived(status?.unlocked && status.conf.walletEnabled ? status.conf.pubkey : undefined);
  $effect(() => {
    const account = walletOwner;
    balance = undefined;
    if (!account) return;
    let active = true;
    send('tipBalance', { account }).then(sats => { if (active) balance = sats; }, () => {});
    return () => { active = false; };
  });

  async function openBackup() {
    await api.runtime.openOptionsPage();
    window.close();
  }

  async function refresh() {
    const [next, tabs] = await Promise.all([send('status'), api.tabs.query({ active: true, currentWindow: true })]);
    if (!next.conf.pubkey) return openBackup();
    const tab = tabs[0], here = captureNetwork(tab?.url);
    const key = `site-${tab?.id ?? -1}` as const;
    const saved = here ? (await api.storage.session.get(key))[key] : undefined;
    site = here;
    reported = saved?.site === here ? saved : undefined;
    status = next;
    const tabUrl = !here && tab?.url && URL.canParse(tab.url) ? new URL(tab.url) : undefined;
    const tabOrigin = tabUrl?.protocol === 'https:' ? tabUrl.origin : undefined;
    if (tabOrigin) {
      const grantKey = `grant-${tab?.id ?? -1}` as const;
      const [grants, allRules] = await Promise.all([
        next.unlocked ? api.storage.session.get(grantKey) : Promise.resolve({} as Record<string, undefined>),
        send('listPermissions', { account: next.conf.pubkey }).catch(() => []),
      ]);
      const grant = grants[grantKey];
      const rules = allRules.filter((rule) => rule.origin === tabOrigin);
      const activeGrant = next.unlocked && grant?.origin === tabOrigin;
      siteAccess = activeGrant || rules.length
        ? {
            origin: tabOrigin,
            host: tabUrl!.host,
            summary: summarizeSitePermissions(rules),
            hasRules: rules.length > 0,
            hasSessionLogin: activeGrant && grant?.loginPubkey === next.conf.pubkey,
          }
        : undefined;
    } else {
      siteAccess = undefined;
    }
    // Once per opening: the Nostr profile of the X account in this tab, when it has a verified link.
    const handle = site === 'x' ? profileHandle(tab?.url) : undefined;
    if (!looked && handle && handle !== next.conf.handle) {
      looked = true;
      send('nostrCard', { handle }).then((found) => (card = found), () => {});
    }
  }

  async function updateCurrentSite(action: 'allowSite' | 'forgetPermissions') {
    if (!status?.conf.pubkey || !siteAccess || updatingSite) return;
    updatingSite = true;
    try {
      await send(action, { account: status.conf.pubkey, origin: siteAccess.origin });
      await refresh();
      notice(action === 'allowSite' ? 'Always allowing ' + siteAccess.host + '.' : 'Permissions revoked.');
    } catch (e) {
      notice((e as Error).message);
    } finally {
      updatingSite = false;
    }
  }

  onMount(() => {
    refresh().catch((e) => notice(e.message));
    const timer = setInterval(() => {
      if (!document.hidden) refresh().catch((e) => notice(e.message));
    }, 1500);
    return () => clearInterval(timer);
  });

  // On X, Facebook and Instagram: what the backup is doing in this tab, as on the toolbar icon.
  const shown = $derived(status && site ? siteState(site, status.conf, status.unlocked, reported) : undefined);
  const count = (n: number, one: string, many: string) => n.toLocaleString() + ' ' + (n === 1 ? one : many);
  // One number: the posts saved from the site in this tab, or the size of the whole backup elsewhere.
  const summary = $derived.by(() => {
    const here = site;
    if (!status) return '';
    if (!here) return count(status.events, 'item', 'items') + ' in your backup';
    if (here !== 'x') return count(status.social?.[here].saved ?? 0, 'post', 'posts') + ' saved from ' + siteName(here);
    const waiting = status.x.drafts + (status.x.media ?? 0);
    return count(status.x.captured, 'post', 'posts') + ' saved from X' + (waiting ? ' · ' + waiting.toLocaleString() + ' in progress' : '');
  });
</script>

<div id="backupActions" hidden={!status}>
  <header class="popupHeader">
    <ProfileCard
      showPicture={false}
      pubkey={status?.conf.pubkey}
      profile={status?.profile}
      readOnly={!status?.unlocked}
      onopen={() => void openBackup()}
    />
    <img class="popupMark" src="icon.svg" alt="Social Backup" title="Social Backup" width="18" height="18" />
  </header>
  <p id="siteState" data-level={shown?.level ?? 'off'} hidden={!shown}>{shown?.text}</p>
  <p id="summary">{summary}</p>
  {#if walletOwner && balance !== undefined}
    <a class="walletBalance" href="wallet.html" target="_blank" rel="noopener" title="Open Cashu wallet">Wallet balance · {count(balance, 'sat', 'sats')}</a>
  {/if}
  <button id="open" onclick={openBackup}>Open backup</button>
  {#if siteAccess}
    <div id="siteAccess" class="siteAccess">
      <div class="siteAccessMeta">
        <strong>{siteAccess.host}</strong>
        <span>
          {#if siteAccess.summary.allAllowed}Always allowed{:else if siteAccess.summary.allDeclined}Always declined{:else if siteAccess.hasRules}Custom access{:else}Ask before signing{/if}
        </span>
      </div>
      <div class="actions">
        {#if status?.unlocked && !siteAccess.summary.allAllowed}
          <button id="allowCurrentSite" class="secondary" disabled={updatingSite}
            onclick={() => updateCurrentSite('allowSite')}>Always allow</button>
        {/if}
        {#if siteAccess.hasRules || siteAccess.hasSessionLogin}
          <button id="revokeCurrentSite" class="secondary" disabled={updatingSite}
            onclick={() => updateCurrentSite('forgetPermissions')}>Revoke</button>
        {/if}
      </div>
    </div>
  {/if}
  {#if status?.conf.handle && !status.xLink}
    <div class="linkAccount">
      <a class="button primary" href="archive.html#sources" target="_blank" rel="noopener">Link your X account to Nostr</a>
      <p class="hint">Optional · Help your followers find you</p>
    </div>
  {/if}
  {#if card}<NostrCardView {card} canFollow={!!status?.unlocked} />{/if}
</div>
