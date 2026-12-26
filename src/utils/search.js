const splitSearchTerms = (keyword) =>
    String(keyword || '').trim().split(/\s+/).filter(Boolean).slice(0, 8);

const escapeLike = (value) => String(value).replace(/[\\%_]/g, '\\$&');

const buildTokenLikeCondition = (columns, keyword) => {
    const terms = splitSearchTerms(keyword);
    if (!terms.length) return { sql: '', params: [] };
    const clauses = [];
    const params = [];
    for (const term of terms) {
        const like = `%${escapeLike(term)}%`;
        clauses.push(`(${columns.map(col => `${col} LIKE ? ESCAPE '\\\\'`).join(' OR ')})`);
        for (let i = 0; i < columns.length; i += 1) params.push(like);
    }
    return {
        sql: clauses.length === 1 ? clauses[0] : `(${clauses.join(' AND ')})`,
        params,
    };
};

module.exports = { splitSearchTerms, buildTokenLikeCondition };
