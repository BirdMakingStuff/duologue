import { EmbedBuilder, EmbedAuthorOptions } from 'discord.js';
import type { Thread } from './ed-handler.js';
import { extractFirstImageUrl } from './ed-content.js';

export default function EdEmbed(threadObj: Thread): EmbedBuilder {
    // Support both list-view (document) and detail-view (content) shapes.
    // Prefer non-empty document, fallback to content. Empty strings fall through.
    const rawDoc = (threadObj as unknown as { document?: string }).document;
    const rawContent = (threadObj as unknown as { content?: string }).content;
    let docText = '';
    if (typeof rawDoc === 'string' && rawDoc.trim().length > 0) {
        docText = rawDoc;
    } else if (typeof rawContent === 'string' && rawContent.trim().length > 0) {
        docText = rawContent;
    }
    const embed = new EmbedBuilder()
        .setColor('#50288c')
        .setTitle(threadObj.title)
        .setURL(`https://edstem.org/au/courses/${threadObj.course_id}/discussion/${threadObj.id}`)
        .setFooter({ text: threadObj.type === 'question' ? `Question #${threadObj.number}` : `Post #${threadObj.number}` })
        .setTimestamp(Date.parse(threadObj.created_at));

    if (docText.trim().length > 0) {
        embed.setDescription(docText.length > 4096 ? docText.substring(0, 4096) : docText);
    }

    const authorName = threadObj.user_id === 0 || threadObj.is_anonymous
        ? `Anonymous #${threadObj.anonymous_id ?? 'N/A'}`
        : threadObj.user?.name;

    if (authorName) {
        const author: EmbedAuthorOptions = {
            name: authorName,
            iconURL: threadObj.user?.avatar ? `https://static.au.edusercontent.com/avatars/${threadObj.user.avatar}?s=128&fallback=1` : undefined,
        };
        embed.setAuthor(author);
    }

    // #17: Add image to embed if thread XML contains a supported <image src>.
    // Multiple images: first valid URL is used, rest ignored. Malformed data is skipped.
    try {
        const rawDoc2 = (threadObj as unknown as { document?: string }).document;
        const rawContent2 = (threadObj as unknown as { content?: string }).content;
        let xmlSource = '';
        if (typeof rawDoc2 === 'string' && rawDoc2.includes('<image')) {
            xmlSource = rawDoc2;
        } else if (typeof rawContent2 === 'string' && rawContent2.includes('<image')) {
            xmlSource = rawContent2;
        } else {
            xmlSource = (typeof rawDoc2 === 'string' ? rawDoc2 : '') + (typeof rawContent2 === 'string' ? rawContent2 : '');
        }
        const imageUrl = extractFirstImageUrl(xmlSource);
        if (imageUrl) {
            embed.setImage(imageUrl);
        }
    } catch {
        // Never prevent notification delivery due to image handling.
    }

    return embed;
}