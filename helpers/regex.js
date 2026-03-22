const blockedTerms = [
    // English profanity
    'fuck',
    'fucking',
    'shit',
    'bitch',
    'asshole',
    'bastard',
    'motherfucker',
    // Filipino profanity
    'putang ina',
    'putangina',
    'tangina',
    'gago',
    'ulol',
    'bobo',
    'inutil',
    'tarantado',
    // Common racist slurs (English/Filipino usage)
    'nigger',
    'nigga',
    'chink',
    'kike',
    'spic',
    'intsik'
];

const escapedTerms = blockedTerms
    .map((term) => term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    // Allow flexible spaces for multi-word phrases.
    .map((term) => term.replace(/\s+/g, '\\s+'));

const blockedRegex = new RegExp(`\\b(${escapedTerms.join('|')})\\b`, 'gi');

function censorReviewText(text) {
    if (!text || typeof text !== 'string') {
        return '';
    }

    return text.replace(blockedRegex, (match) => '*'.repeat(match.length));
}

module.exports = {
    censorReviewText,
    blockedRegex,
};
