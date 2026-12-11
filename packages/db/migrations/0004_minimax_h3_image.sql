alter table channel_revisions
  drop constraint channel_revisions_protocol_check,
  add constraint channel_revisions_protocol_check
    check (protocol in ('openai-images', 'gemini', 'minimax-h3-image', 'mock'));
