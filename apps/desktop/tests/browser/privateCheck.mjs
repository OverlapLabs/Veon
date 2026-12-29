// Only fake the local session and the tool process. All HTTP requests use the test server.
export async function installLocalCheck(page, api, who) {
  await page.exposeFunction('checkRequest', (path, body) => api(who, path, body));
  await page.evaluate(() => {
    const session = {
      adapter_kind: 'claude_code', session_id: 'private-id', workspace_path: '/private/mobile-app',
      title: 'private-title', preview: 'private-history', surface: 'cli', capability_mode: 'active',
      updated_at: new Date().toISOString(), supported_attach_modes: ['fork_new_session'],
    };
    const candidate = { session, score: 0.9, reasons: [] };
    window.localChecks = [];
    window.stopped = [];
    window.__TAURI_INTERNALS__ = {
      async invoke(cmd, args) {
        if (cmd === 'match_call_sessions') return { candidates: [candidate], recommended: candidate };
        if (cmd === 'draft_private_reply') {
          window.localChecks.push(args);
          if (window.localChecks.length === 1) return new Promise(resolve => { window.completeDraft = resolve; });
          return '草稿，尚待确认';
        }
        if (cmd === 'cancel_private_reply') { window.stopped.push(args.id); return; }
        if (cmd === 'scrub_outbound_preview') return { redacted_text: args.text, findings: [] };
        if (cmd === 'room_audience') return window.checkRequest('/rooms/' + args.roomId + '/audience');
        if (cmd === 'invitation_audience') return window.checkRequest('/invitations/' + args.id + '/audience');
        if (cmd === 'reply_to_invitation' || cmd === 'post_reviewed_reply') {
          delete window.__TAURI_INTERNALS__;
          window.reviewed = args.request;
          const path = cmd === 'reply_to_invitation' ? '/invitations/' + args.id + '/reply'
            : '/rooms/' + args.roomId + '/reviewed-replies/' + args.id;
          return window.checkRequest(path, args.request);
        }
        if (cmd === 'get_adapter_cli_statuses' || cmd === 'discover_local_sessions') return [];
        if (cmd === 'check_room_context_staleness') return {};
        throw new Error('Unexpected command ' + cmd);
      },
    };
  });
}
