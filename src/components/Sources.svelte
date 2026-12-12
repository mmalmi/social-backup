<script lang="ts">
  import type { SocialNetwork } from '../types.ts';
  import { send } from '../ui.ts';
  import type { SourceSettings, SourcesView } from './views.ts';
  import XStats from './XStats.svelte';
  import XOnNostr from './XOnNostr.svelte';
  import Tips from './Tips.svelte';
  import BrandLogo from './BrandLogo.svelte';

  // Switches save as they change. A username saves only when the user chooses Save or presses
  // Enter, because a partial username would back up someone else's profile.
  let { save, activeAccount }: { save: () => Promise<void>; activeAccount?: string } = $props();

  type Source = 'x' | SocialNetwork;
  const sources = ['x', 'facebook', 'instagram'] as const;
  const networks: { id: SocialNetwork; label: string; field: string; placeholder: string }[] = [
    { id: 'facebook', label: 'Facebook', field: 'Username or numeric profile ID', placeholder: 'yourname' },
    { id: 'instagram', label: 'Instagram', field: 'Username', placeholder: '@yourname' },
  ];

  let view = $state<SourcesView>();
  // What is stored, and what is typed into each username field.
  let saved = $state<Record<Source, string>>({ x: '', instagram: '', facebook: '' });
  let typed = $state<Record<Source, string>>({ x: '', instagram: '', facebook: '' });
  let capture = $state<Record<Source, boolean>>({ x: true, instagram: true, facebook: true });
  let skipCrossposts = $state(true);
  let tipButtons = $state(false);
  let markSaved = $state(true);
  let tipCurrency = $state('');
  let saving = $state<Source>();
  let suggestions = $state<Partial<Record<Source, string>>>({});

  $effect(() => {
    if (!activeAccount) return;
    let request = 0;
    function detect() {
      const current = ++request;
      suggestions = {};
      for (const source of sources) {
        send('suggestAccount', { source }).then((handle) => {
          if (current === request && handle) suggestions[source] = handle;
        }, () => {});
      }
    }
    detect();
    window.addEventListener('focus', detect);
    return () => {
      ++request;
      window.removeEventListener('focus', detect);
    };
  });

  // Matches how settings store a username.
  const normal = (value: string) => value.trim().replace(/^@/, '').toLowerCase();
  const dirty = (source: Source) => normal(typed[source]) !== saved[source];
  const anyDirty = $derived(sources.some(dirty));

  /**
   * Shows the latest status. `replace` loads every field from settings, for a new profile.
   * `sync` updates stored values but keeps usernames the user is still editing.
   */
  export function show(next: SourcesView, mode: 'replace' | 'sync' | 'none') {
    view = next;
    if (mode === 'none') return;
    const conf = next.conf;
    const stored: Record<Source, string> = {
      x: conf.handle,
      instagram: conf.social?.instagram?.handle ?? '',
      facebook: conf.social?.facebook?.handle ?? '',
    };
    for (const source of sources) {
      if (mode === 'replace' || !dirty(source)) typed[source] = stored[source];
      saved[source] = stored[source];
    }
    capture = {
      x: conf.capture,
      instagram: conf.social?.instagram?.capture ?? true,
      facebook: conf.social?.facebook?.capture ?? true,
    };
    skipCrossposts = conf.skipCrossposts !== false;
    tipButtons = conf.tipButtons === true;
    markSaved = conf.markSaved !== false;
    tipCurrency = conf.tipCurrency ?? '';
  }

  /** Stages usernames from the setup step as saved; the caller then saves settings. */
  export function useUsernames(next: Partial<Record<Source, string>>) {
    for (const source of sources) {
      const value = next[source];
      if (value === undefined) continue;
      // Show the username as it is stored, without waiting for the next status refresh.
      saved[source] = typed[source] = normal(value);
    }
  }

  /** The settings to store: switches as shown, usernames only as saved. */
  export function values(): SourceSettings {
    return {
      handle: saved.x,
      capture: capture.x,
      skipCrossposts,
      tipButtons,
      markSaved,
      tipCurrency,
      social: {
        instagram: { handle: saved.instagram, capture: capture.instagram },
        facebook: { handle: saved.facebook, capture: capture.facebook },
      },
    };
  }

  async function saveUsername(source: Source) {
    if (!dirty(source) || saving) return;
    const previous = saved[source];
    saved[source] = normal(typed[source]);
    saving = source;
    try {
      await save();
    } catch {
      // The page already showed the error. Keep the typed username marked as unsaved.
      saved[source] = previous;
    } finally {
      saving = undefined;
    }
  }
  const finish = (source: Source) => (event: KeyboardEvent) => {
    if (event.key === 'Enter') void saveUsername(source);
  };
  const toggle = () => void save().catch(() => {});
  const fieldId = (source: Source) => (source === 'x' ? 'handle' : source + 'Handle');
  const count = (n: number) => n.toLocaleString();
  const locked = $derived(!view?.unlocked);
</script>

<svelte:window
  onbeforeunload={(event) => {
    if (anyDirty) event.preventDefault();
  }}
/>

{#snippet username(source: Source, label: string, placeholder: string)}
  {@const suggestion = suggestions[source]}
  <label for={fieldId(source)}>{label}</label>
  <div class="usernameRow">
    <input
      id={fieldId(source)}
      bind:value={typed[source]}
      onkeydown={finish(source)}
      {placeholder}
      autocomplete="off"
      spellcheck="false"
    />
    {#if dirty(source)}
      <button type="button" id={fieldId(source) + 'Save'} disabled={saving === source} onclick={() => saveUsername(source)}
        >Save</button
      >
    {/if}
  </div>
  <div class="usernameNote" aria-live="polite">
    {#if dirty(source)}
      <span class="unsaved">Unsaved changes</span>
    {:else if suggestion && normal(suggestion) !== normal(saved[source])}
      <button type="button" class="suggestion" id={fieldId(source) + 'Suggestion'}
        onclick={() => {
          typed[source] = suggestion;
          document.getElementById(fieldId(source))?.focus();
        }}>Use signed-in account · {source === 'facebook' ? suggestion : '@' + suggestion}</button>
    {/if}
  </div>
{/snippet}

<h2>Sources</h2>
<p class="hint">
  Saving a username with backup on lets Social Backup sign public posts with your Nostr key and send them to your
  relays as you browse that profile. Private and unverified posts stay on this device.
</p>
<p id="sourcesReadOnly" class="hint" hidden={!locked}>Read-only mode. Sign in with your secret key to turn on backup.</p>
<label class="check"
  ><input type="checkbox" id="markSaved" bind:checked={markSaved} onchange={toggle} /> Show a flower on my posts once
  they're backed up</label
>
<label class="check"
  ><input type="checkbox" id="skipCrossposts" bind:checked={skipCrossposts} onchange={toggle} disabled={locked} /> Skip
  posts already on Nostr</label
>

<section class="source" aria-labelledby="xTitle">
  <div class="sourceHeader">
    <h3 id="xTitle" aria-label="X"><BrandLogo network="x" /></h3>
    {#if saved.x && !dirty('x') && saving !== 'x'}
      <div class="sourceLinks">
        <a href={'https://x.com/' + saved.x} target="_blank" rel="noopener noreferrer">Open posts <span aria-hidden="true">↗</span></a>
        <a href={'https://x.com/' + saved.x + '/with_replies'} target="_blank" rel="noopener noreferrer">Open replies <span aria-hidden="true">↗</span></a>
      </div>
    {/if}
  </div>
  {@render username('x', 'Username', '@yourname')}
  <label class="check"
    ><input type="checkbox" id="capture" bind:checked={capture.x} onchange={toggle} disabled={locked} /> Back up my X posts
    and replies</label
  >
  <XStats x={view?.x} localX={view?.localX} />
  <XOnNostr {view} />
</section>

{#each networks as network (network.id)}
  {@const counts = view?.social?.[network.id]}
  <section class="source" aria-labelledby={network.id + 'Title'}>
    <h3 class="accountLabel" id={network.id + 'Title'}><BrandLogo network={network.id} />{network.label}</h3>
    {@render username(network.id, network.field, network.placeholder)}
    <label class="check"
      ><input
        type="checkbox"
        id={network.id + 'Capture'}
        bind:checked={capture[network.id]}
        onchange={toggle}
        disabled={locked}
      /> Back up my {network.label} posts</label
    >
    <p id={network.id + 'Count'} class="sourceCount">
      {counts?.saved
        ? [
            count(counts.saved) + ' backed up',
            count(counts.signed) + ' prepared for sharing',
            counts.matched ? count(counts.matched) + ' already on Nostr' : '',
          ]
            .filter(Boolean)
            .join(' · ')
        : 'No posts backed up yet'}
    </p>
  </section>
{/each}

<Tips bind:enabled={tipButtons} bind:currency={tipCurrency} lightning={view?.lightning} onchange={toggle} />
