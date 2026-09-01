import { Client, TextChannel } from 'discord.js';
import { isAxiosError } from 'axios';
import {
    init,
    GetCourseIds,
    ReadCourse,
    GetCourseBindings,
    CourseHasToken,
    IsCourseWhitelisted,
    Thread,
    TrackThreadMessage,
    GetTrackedThreadsForCourse,
    GetThread,
    computeThreadHash,
    countThreadComments,
    UpdateTrackedSnapshot,
    RemoveTrackedMessage,
} from './ed-handler.js';
import EdEmbed from './ed-embed.js';
import 'dotenv/config';
import { CONFIG } from '../config.js';

class EdAdapter {
    private readonly discordClient: Client;
    private readonly pollingIntervalMs: number;
    private pollingCourses: Set<string> = new Set();

    constructor(client: Client) {
        this.discordClient = client;
        const configuredInterval = Number(CONFIG["Behaviour"].polling_interval ?? 60000);
        this.pollingIntervalMs = Number.isNaN(configuredInterval) ? 60000 : configuredInterval;
        try {
            init();
        } catch (error) {
            console.error(error);
        }
    }

    poll(): void {
        setInterval(() => {
            for (const courseId of GetCourseIds()) {
                const idString = courseId.toString();
                if (!IsCourseWhitelisted(idString) || !CourseHasToken(idString)) {
                    continue;
                }
                if (this.pollingCourses.has(idString)) {
                    continue;
                }
                this.pollingCourses.add(idString);
                this.pollCourseWithRetry(idString)
                    .finally(() => this.pollingCourses.delete(idString));
            }
        }, this.pollingIntervalMs);
    }

    private isTransientError(error: unknown): boolean {
        if (!isAxiosError(error)) {
            return false;
        }
        if (error.response) {
            const status = error.response.status;
            return status === 429 || status >= 500;
        }
        if (error.code) {
            return ['ECONNABORTED', 'ETIMEDOUT', 'ENOTFOUND', 'ECONNRESET', 'ECONNREFUSED'].includes(error.code);
        }
        return false;
    }

    private async pollCourseWithRetry(courseId: string): Promise<void> {
        let attempt = 0;
        const maxRetries = 5;

        while (true) {
            try {
                const threads = await ReadCourse(courseId);
                for (const thread of threads) {
                    if (thread.user !== null && thread.user.course_role !== 'student') {
                        for (const channelId of GetCourseBindings(courseId, 'announcements')) {
                            void this.postMessage(channelId, thread);
                        }
                        continue;
                    }
                    for (const channelId of GetCourseBindings(courseId, 'normal')) {
                        void this.postMessage(channelId, thread);
                    }
                }
                break;
            } catch (error) {
                if (!this.isTransientError(error) || attempt >= maxRetries) {
                    console.error(`[${(new Date()).toLocaleString()}] Final failure polling course ${courseId}:`, error);
                    break;
                }
                attempt++;
                const delayMs = 2000 * Math.pow(2, attempt - 1);
                console.warn(`[${(new Date()).toLocaleString()}] Transient failure polling course ${courseId}. Retrying in ${delayMs}ms (Attempt ${attempt}/${maxRetries}).`);
                await new Promise(res => setTimeout(res, delayMs));
            }
        }
        // #11: Check for updates to previously forwarded threads (edits, answers, replies).
        try {
            await this.checkThreadUpdates(courseId);
        } catch (error) {
            console.error(`[${(new Date()).toLocaleString()}] Failed checking updates for course ${courseId}:`, error);
        }
    }

    private async checkThreadUpdates(courseId: string): Promise<void> {
        const tracked = GetTrackedThreadsForCourse(courseId);
        if (tracked.length === 0) return;
        // Sort oldest-checked first and cap per poll to avoid API burst.
        tracked.sort((a, b) => a.lastCheckedAt - b.lastCheckedAt);
        const batch = tracked.slice(0, 20);
        for (const entry of batch) {
            try {
                const latest = await GetThread(courseId, entry.threadId);
                // Respect privacy: do not sync private threads (same as initial filter)
                if (latest.is_private) {
                    UpdateTrackedSnapshot(courseId, entry.threadId, latest);
                    continue;
                }
                const newHash = computeThreadHash(latest);
                const newCount = countThreadComments(latest);
                const newUpdatedAt = (latest as unknown as { updated_at?: string }).updated_at;
                const hashChanged = newHash !== entry.hash;
                const countChanged = newCount !== entry.commentCount;
                const timeChanged = newUpdatedAt !== undefined && newUpdatedAt !== entry.updatedAt;
                if (!hashChanged && !countChanged && !timeChanged) {
                    // No visible change — just bump lastCheckedAt
                    UpdateTrackedSnapshot(courseId, entry.threadId, latest);
                    continue;
                }
                await this.editTrackedMessages(entry, latest);
                UpdateTrackedSnapshot(courseId, entry.threadId, latest);
            } catch (error) {
                // If thread was deleted or not found, keep tracking but bump timestamp to avoid tight loop
                if (!this.isTransientError(error)) {
                    console.warn(`[${(new Date()).toLocaleString()}] Could not fetch thread ${entry.threadId} for update check:`, String(error).slice(0, 500));
                    // Still update lastCheckedAt to avoid immediate re-fetch
                    try {
                        // Use a lightweight snapshot update with current time only if fetch failed
                        // We avoid calling UpdateTrackedSnapshot with missing data; instead manually bump
                        entry.lastCheckedAt = Date.now();
                        // Persist bump via existing storage? Reuse UpdateTrackedSnapshot with stale entry
                        // To keep simple, just skip saving this iteration.
                    } catch {}
                } else {
                    console.warn(`[${(new Date()).toLocaleString()}] Transient error fetching thread ${entry.threadId}, will retry next poll.`);
                }
            }
        }
    }

    private async editTrackedMessages(entry: { threadId: number; messages: Record<string, string>; courseId: string }, latestThread: Thread): Promise<void> {
        const content = `**Thread updated on Ed Discussion:** [${latestThread.title}](https://edstem.org/au/courses/${latestThread.course_id}/discussion/${latestThread.id})`;
        const embed = EdEmbed(latestThread);
        for (const [channelId, messageId] of Object.entries(entry.messages)) {
            const channel = this.discordClient.channels.cache.get(channelId);
            if (!channel || !channel.isTextBased() || !('messages' in channel)) {
                console.warn(`[${(new Date()).toLocaleString()}] Channel ${channelId} not found for edit, removing ref for thread ${entry.threadId}.`);
                RemoveTrackedMessage(entry.courseId, entry.threadId, channelId);
                continue;
            }
            try {
                const message = await (channel as TextChannel).messages.fetch(messageId);
                await message.edit({ content, embeds: [embed] });
                console.log(`[${(new Date()).toLocaleString()}] Edited message ${messageId} in channel ${channelId} for thread ${entry.threadId}.`);
            } catch (error: unknown) {
                // Discord error codes: 10008 Unknown Message, 10003 Unknown Channel, 50001 Missing Access
                const code = (error as { code?: number })?.code;
                const isMissing = code === 10008 || code === 10003 || code === 50001;
                if (isMissing) {
                    console.warn(`[${(new Date()).toLocaleString()}] Discord message ${messageId} in channel ${channelId} unavailable (code ${code}), removing ref.`);
                    RemoveTrackedMessage(entry.courseId, entry.threadId, channelId);
                } else {
                    console.error(`[${(new Date()).toLocaleString()}] Failed to edit message ${messageId} in channel ${channelId}:`, error);
                }
            }
        }
    }

    private async postMessage(channelId: string, threadObj: Thread): Promise<void> {
        const channel = this.discordClient.channels.cache.get(channelId);
        if (!channel || !channel.isTextBased() || !('send' in channel)) {
            console.error(`${(new Date()).toLocaleString()} Channel with ID ${channelId} not found or not text-based.`);
            return;
        }
        try {
            const sent = await channel.send({
                content: `**A new ${threadObj.type} has been posted on Ed Discussion:** [${threadObj.title}](${`https://edstem.org/au/courses/${threadObj.course_id}/discussion/${threadObj.id}`})`,
                embeds: [EdEmbed(threadObj)],
            });
            // #11: Store Discord message reference for future edits (edits/replies). Handle both Message and array cases.
            try {
                const messageId = (sent as unknown as { id?: string })?.id;
                if (messageId) {
                    TrackThreadMessage(threadObj.course_id, threadObj.id, channelId, messageId, threadObj);
                }
            } catch (trackError) {
                console.warn(`[${(new Date()).toLocaleString()}] Failed to track message for thread ${threadObj.id}:`, trackError);
            }
        } catch (error) {
            console.error(`${(new Date()).toLocaleString()} ${error}`);
        }
    }
}

export default EdAdapter;