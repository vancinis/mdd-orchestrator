import { Rpc } from '@opencode/plugin/rpc';
import { z } from 'zod';

const sessionID = z.string().min(1).max(256);
const name = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/);
const warning = z.literal('profile-deleted');
const errors = {
  selection: z.strictObject({
    reason: z.enum(['settings', 'session', 'agent', 'profile', 'model', 'conflict', 'save', 'failed']),
    sessionID: sessionID.optional(),
  }),
};

export const sessionProfileRpc = Rpc.define({
  id: 'mdd-profile',
  methods: {
    list: {
      input: z.strictObject({ sessionID: sessionID.optional() }),
      output: z.strictObject({ names: z.array(name), global: name, selected: name.optional(), warning: warning.optional() }),
      errors,
    },
    choose: {
      input: z.strictObject({ sessionID: sessionID.optional(), profile: name.nullable() }),
      output: z.strictObject({ sessionID, selected: name.optional(), warning: warning.optional() }),
      errors,
    },
  },
  events: { warning: { schema: z.strictObject({ sessionID, reason: warning }) } },
});

export function sameModel(
  left?: { providerID: string; id: string; variant?: string },
  right?: { providerID: string; id: string; variant?: string },
): boolean {
  if (!left || !right) return left === right;
  return left.providerID === right.providerID && left.id === right.id &&
    (left.variant ?? 'default') === (right.variant ?? 'default');
}
