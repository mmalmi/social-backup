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
<details id="requestDetails" hidden={!event} open={!!event && !isPost}>
  <summary>Request details{event ? ' · ' + permissionLabel(event.kind) : ''}</summary>
  <pre id="event">{details}</pre>
</details>
{#if request}
  <div class="actions">
    <button id="deny" class="secondary" disabled={deciding} onclick={() => decide(false, 'once')}>Decline</button>
    <button id="allow" disabled={deciding} onclick={() => decide(true, 'once')}>Allow once</button>
    {#if !request.http?.requireOnce}
      <button id="allowSite" class="siteAllow" aria-describedby="siteScopeHint" disabled={deciding}
        onclick={() => decide(true, 'site')}>Always allow this site</button>
    {/if}
  </div>
  {#if request.http?.requireOnce}
    <p class="hint" id="httpOnceHint">Cross-site and write HTTP requests require individual approval.</p>
  {:else}
    {@const kind = event ? permissionLabel(event.kind) : 'logins'}
    <p class="hint" id="siteScopeHint">“Always allow this site” approves login and all signatures for {request.origin}, including profile changes and deletions. Cross-site and write HTTP requests still ask.</p>
    <details class="moreChoices">
      <summary>More choices for this site</summary>
      <div class="rememberChoices">
        <div class="permissionChoice" role="group" aria-label={'Only ' + kind}>
          <span>Only {kind}</span>
          <button class="secondary" aria-label={'Always decline ' + kind} disabled={deciding}
            onclick={() => decide(false, 'kind')}>Always decline</button>
          <button class="secondary" aria-label={'Always allow ' + kind} disabled={deciding}
            onclick={() => decide(true, 'kind')}>Always allow</button>
        </div>
        <div class="permissionChoice" role="group" aria-label="All requests from this site">
          <span>All requests from this site</span>
          <button class="secondary" aria-label="Always decline all requests from this site" disabled={deciding}
            onclick={() => decide(false, 'site')}>Always decline</button>
        </div>
      </div>
    </details>
  {/if}
{/if}
