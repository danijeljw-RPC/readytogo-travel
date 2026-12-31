import type { Services } from "../lib/api.ts";
import type { Db } from "../lib/db.ts";
import { hasCents } from "../lib/money.ts";
import { publish, type PublishResult, textProblem } from "./settings.ts";

export const channels = ["PayPal", "Wise", "Revolut"] as const;
export type Channel = (typeof channels)[number];
export interface ChannelInput {
  minimumPoints: number;
  /** In AUD, taken from what the points are worth. */
  fee: number;
}
export interface ChannelSettings extends ChannelInput { id: number; channel: Channel }

/** What each open channel asks for at that moment. One that is missing is closed. */
export const channelsAt = (db: Db, at: Date): Promise<ChannelSettings[]> => db.query<ChannelSettings>(
  `select * from (
     select distinct on (channel) id, channel, minimum_points as "minimumPoints", fee from rewards.payout_channels
      where created_at <= $1 order by channel, created_at desc, id desc) newest
    where "minimumPoints" is not null order by channel`, [at]);

/** What is wrong with a channel's settings. The staff pages ask the same before a preview. */
export const channelProblem = (channel: Channel, settings: ChannelInput | null, reason: string): string | null =>
  textProblem("reason", reason, 500)
  ?? (!channels.includes(channel) ? "payout_channel_unknown"
    : !settings ? null
      : !Number.isSafeInteger(settings.minimumPoints) || settings.minimumPoints < 1 ? "payout_minimum_invalid"
        : !hasCents(settings.fee) || settings.fee < 0 || settings.fee > 10_000 ? "payout_fee_invalid" : null);

/** Opens a channel or changes what it asks for from now on, or closes it when there are no settings. */
export const publishChannel = (
  services: Pick<Services, "db" | "now">, staffSubject: string, channel: Channel, settings: ChannelInput | null, reason: string, requestId: string,
): Promise<PublishResult> => publish(services, "payout_channels", staffSubject, reason, requestId, () => channelProblem(channel, settings, reason),
  () => ({ channel, minimum_points: settings?.minimumPoints ?? null, fee: settings?.fee ?? null }));
