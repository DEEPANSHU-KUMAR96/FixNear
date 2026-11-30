export const toIssueView = (issue, userId) => {
    const view = typeof issue.toObject === "function" ? issue.toObject() : { ...issue };
    const upvotes = Array.isArray(view.upvotes) ? view.upvotes : [];
    delete view.upvotes;
    view.isUpvoted = Boolean(
        userId && upvotes.some((id) => String(id) === String(userId))
    );
    return view;
};

export const toPublicIssueView = (issue, userId) => {
    const view = toIssueView(issue, userId);
    delete view.createdBy;
    delete view.geoLocation;
    delete view.representativeContext;
    return view;
};
