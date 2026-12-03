import { z } from 'zod';

/*
 * What a stack tells a client it has never met: which product it is, which
 * version of the API it speaks, what it added since, and where its call
 * controller is. A phone app learns a stack from this answer, not from the
 * build it was shipped with.
 *
 * A client parses it leniently on purpose: a field a newer stack adds is
 * dropped, not refused, and a feature name it does not know is ignored.
 */
// A client reads `apiVersion` on its own before parsing the rest with this,
// or a later version's changed field fails the parse before it can say "update".
export const ServerInfoSchema = z.object({
  product: z.literal('iziphone'),
  /**
   * Goes up by one only when a client already in people's hands could not
   * survive the change. A client refuses a version above the highest it
   * knows, and tells its user to update.
   */
  apiVersion: z.number().int().positive(),
  /** Names of what was added since version 1 that a client may look for. */
  features: z.array(z.string().min(1)),
  /** The call controller's public address; null when the stack was not told it. */
  callControllerUrl: z.url().nullable(),
});

/**
 * The web app's `/.well-known/iziphone`: the one thing a client learns from
 * the address a person opens in the browser, which is where the API is.
 */
export const ApiLocationSchema = z.object({
  apiUrl: z.url(),
});

export type ServerInfo = z.infer<typeof ServerInfoSchema>;
export type ApiLocation = z.infer<typeof ApiLocationSchema>;
