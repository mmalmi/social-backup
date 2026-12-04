<script lang="ts">
  import { onMount } from 'svelte';
  import { npubEncode } from 'nostr-tools/nip19';
  import type { Approval, ApprovalScope } from '../types.ts';
  import { notice, send } from '../ui.ts';
  import { permissionLabel } from '../signer-storage.ts';

  const id = location.hash.slice(1);
  let request = $state<Approval>();
  let deciding = $state(false);

  onMount(() => {
    send('approval', { id })
      .then((r) => (request = r))
      .catch((e) => notice(e.message));
  });

  const event = $derived(request?.event);
  const isPost = $derived(event?.kind === 1 && !!event.content.trim());
  const title = $derived(
    !request ? 'Review request' : request.http ? 'Authorize this HTTP request?' :
      isPost ? 'Allow this website to use this post?' : event ? 'Approve this request?' : 'Allow website login?',
  );
  // Show invisible direction and spacing characters so a request cannot hide its real content.
  const details = $derived(
    event
      ? JSON.stringify(event, null, 2).replace(
          /[؜​-‏‪-‮⁠-⁩﻿]/g,
          (ch) => '\\u' + ch.charCodeAt(0).toString(16).padStart(4, '0'),
        )
      : '',
  );

  async function decide(allow: boolean, scope: ApprovalScope) {
    if (deciding || !request) return;
    deciding = true;
    try {
      await send('approval', { id, decision: allow, scope });
      window.close();
    } catch (e) {
      deciding = false;
      notice((e as Error).message);
    }
  }
</script>

<h1 id="reviewTitle">{title}</h1>
{#if request}
  <p id="origin"><strong>{request.origin}</strong>
    {#if event}wants to sign as {npubEncode(request.pubkey)}.{:else}wants your public key to sign you in.{/if}
  </p>
{/if}
{#if request?.http}
  <p id="httpRequest"><strong>{request.http.method}</strong> <bdi>{request.http.url}</bdi></p>
{/if}
<p id="postPreview" hidden={!isPost}>{isPost ? event?.content : ''}</p>
<details id="requestDetails" hidden={!event} open={!!event}>
  <summary>Request details{event ? ' · ' + permissionLabel(event.kind) : ''}</summary>
  <pre id="event">{details}</pre>
</details>
{#snippet rule(scope: ApprovalScope, label: string)}
  <div class="permissionChoice" role="group" aria-label={label} aria-describedby={scope === 'site' ? 'siteScopeHint' : undefined}>
    <span>{label}</span>
    <button class="secondary" aria-label={'Always decline ' + label.toLowerCase()} disabled={deciding}
      onclick={() => decide(false, scope)}>Decline</button>
    <button class="secondary" aria-label={'Always allow ' + label.toLowerCase()} disabled={deciding}
      onclick={() => decide(true, scope)}>Allow</button>
  </div>
{/snippet}
{#if request}
  <div class="actions">
    <button id="deny" class="secondary" disabled={deciding} onclick={() => decide(false, 'once')}>Decline</button>
    <button id="allow" disabled={deciding} onclick={() => decide(true, 'once')}>Allow once</button>
  </div>
{/if}
{#if request && !request.http?.requireOnce}
  <section aria-labelledby="rememberTitle" class="rememberChoices">
    <h2 id="rememberTitle">Remember for this site</h2>
    {#if event}
      {@const kind = permissionLabel(event.kind)}
      {@render rule('kind', kind.charAt(0).toUpperCase() + kind.slice(1))}
      {@render rule('signing', 'All signatures')}
    {:else}
      {@render rule('kind', 'Logins')}
    {/if}
    {@render rule('site', 'All operations')}
    <p class="hint" id="siteScopeHint">“All operations” includes login, profile changes and deletions. It replaces this site’s earlier choices. HTTP requests require fresh approval except for GET and HEAD requests to this site.</p>
  </section>
{/if}
