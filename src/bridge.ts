const RELOAD_ERROR = 'Account access is unavailable. Reload this page and try again.';

function installBridge(token: string) {
  const api = globalThis.browser ?? chrome;
  const expectedId = api.runtime?.id;
  globalThis.socialBackupBridge?.abort();
  const controller = new AbortController();
  globalThis.socialBackupBridge = controller;

  const isInvalidated = (error?: unknown) =>
    Boolean(expectedId && !api.runtime?.id) ||
    (error instanceof Error && /context invalidated/i.test(error.message));

  // After an extension update or reload, a newly attached bridge runs in a new
  // isolated world while this invalidated listener can remain on `window`.
  // Wait briefly for a live replacement to claim the request before replying.
  function replyIfUnclaimed(id: string) {
    let claimed = false;
    const onClaim = (e: MessageEvent) => {
      if (
        e.source !== window ||
        e.origin !== location.origin ||
        e.data?.id !== id ||
        (e.data?.channel !== 'social-backup-bridge-ack' &&
          e.data?.channel !== 'social-backup-response')
      )
        return;
      claimed = true;
      clearTimeout(timer);
      window.removeEventListener('message', onClaim);
      controller.abort();
    };
    const timer = setTimeout(() => {
      window.removeEventListener('message', onClaim);
      if (claimed) return;
      window.postMessage(
        {
          channel: 'social-backup-response',
          id,
          ok: false,
          error: RELOAD_ERROR,
        },
        location.origin,
      );
    }, 150);
    window.addEventListener('message', onClaim);
  }

  window.addEventListener(
    'message',
    async (e) => {
      const data = e.data;
      if (
        e.source !== window ||
        e.origin !== location.origin ||
        data?.channel !== 'social-backup-request' ||
        typeof data.id !== 'string' ||
        data.id.length > 64
      )
        return;
      if (isInvalidated()) {
        replyIfUnclaimed(data.id);
        return;
      }
      window.postMessage(
        { channel: 'social-backup-bridge-ack', id: data.id },
        location.origin,
      );
      try {
        const registration = await api.runtime.sendMessage({ type: 'registerBridge', token });
        if (!registration?.ok) {
          window.postMessage(
            {
              channel: 'social-backup-response',
              id: data.id,
              ok: false,
              error:
                typeof registration?.error === 'string' && registration.error
                  ? registration.error
                  : 'Account access is unavailable.',
            },
            location.origin,
          );
          return;
        }
        const reply = await api.runtime.sendMessage({
          type: 'nip07',
          token,
          method: data.method,
          event: data.event,
        });
        if (!reply || typeof reply.ok !== 'boolean') {
          window.postMessage(
            {
              channel: 'social-backup-response',
              id: data.id,
              ok: false,
              error: 'Account access is unavailable.',
            },
            location.origin,
          );
          return;
        }
        window.postMessage(
          { channel: 'social-backup-response', id: data.id, ...reply },
          location.origin,
        );
      } catch (error) {
        if (isInvalidated(error)) {
          replyIfUnclaimed(data.id);
          return;
        }
        window.postMessage(
          {
            channel: 'social-backup-response',
            id: data.id,
            ok: false,
            error: 'Account access is unavailable.',
          },
          location.origin,
        );
      }
    },
    { signal: controller.signal },
  );
}

installBridge(crypto.randomUUID());
