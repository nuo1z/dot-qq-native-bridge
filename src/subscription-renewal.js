// Private deployment extension: refresh a still-active owner subscription only.
export const renewalTool = {
  name: 'renew_qq_subscription', title: 'Renew the current QQ subscription',
  description: 'Use for owner-authorized renewal, including an explicitly scheduled renewal task. Reuses the current active QQ owner subscription and its existing callback, signing secret and generation. Performs a fresh signed callback verification before extending the bridge lease. No new subscription, callback URL or credentials are accepted. Refuses missing, expired or revoked subscriptions. Check renewed and expires_at; success does not configure a scheduler or prove a future scheduled run.',
  inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  outputSchema: { type: 'object', properties: {
    renewed: { type: 'boolean' }, previous_expires_at: { type: 'string', format: 'date-time' },
    expires_at: { type: 'string', format: 'date-time' }, callback_hostname: { type: 'string' },
    same_subscription: { type: 'boolean', const: true }
  }, required: ['renewed','previous_expires_at','expires_at','callback_hostname','same_subscription'], additionalProperties: false },
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true }
};
