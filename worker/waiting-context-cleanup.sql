SELECT cron.schedule(
    'hushpair_expire_waiting_context',
    '* * * * *',
    $job$
    UPDATE tg_connect.queue
       SET ai_context = NULL, ai_context_expires = NULL
     WHERE ai_context_expires <= now()
    $job$
);
