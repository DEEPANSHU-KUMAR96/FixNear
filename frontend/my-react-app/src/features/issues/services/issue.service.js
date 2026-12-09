import axios from 'axios';
import { normalizeApiError } from '../../../utils/api-error.utils';

const Api = axios.create({
    baseURL: import.meta.env.VITE_URL || 'http://localhost:3000/api/',
    withCredentials: true,
});

const getToken = () => {
    const raw = localStorage.getItem('token');
    if (!raw) return null;
    try {
        const parsed = JSON.parse(raw);
        return typeof parsed === 'string' ? parsed : raw;
    } catch {
        return raw;
    }
};

// Automatic Authorization and Content-Type negotiation
Api.interceptors.request.use((config) => {
    const token = getToken();
    if (token) {
        config.headers.Authorization = `Bearer ${token}`;
    }
    if (typeof FormData !== 'undefined' && config.data instanceof FormData) {
        delete config.headers['Content-Type'];
    } else if (!config.headers['Content-Type']) {
        config.headers['Content-Type'] = 'application/json';
    }
    return config;
});

const toIssuePayload = (data) => {
    if (typeof File !== 'undefined' && data?.image instanceof File) {
        const formData = new FormData();
        Object.entries(data).forEach(([key, value]) => {
            if (key !== 'image' && value !== undefined && value !== null) {
                formData.append(key, value);
            }
        });
        formData.append('image', data.image);
        return formData;
    }

    const payload = { ...data };
    if (!payload.image) {
        delete payload.image;
    }
    // Drop null/undefined coordinate fields so backend ignores them when not set
    if (payload.latitude === null || payload.latitude === undefined) {
        delete payload.latitude;
    }
    if (payload.longitude === null || payload.longitude === undefined) {
        delete payload.longitude;
    }
    return payload;
};

export async function createIssue(data) {
    try {
        const payload = toIssuePayload(data);
        const response = await Api.post('issues/create', payload);
        return response.data;
    } catch (err) {
        throw normalizeApiError(err, 'Failed to create issue');
    }
}

export async function getAllIssues() {
    try {
        const response = await Api.get('issues/all');
        return response.data;
    } catch (err) {
        throw normalizeApiError(err, 'Failed to fetch issues');
    }
}

export async function getMyIssues() {
    try {
        const response = await Api.get('issues/get-issue');
        return response.data;
    } catch (err) {
        throw normalizeApiError(err, 'Failed to fetch your issues');
    }
}

export async function searchIssues(query = '') {
    try {
        const response = await Api.get(`issues/my?search=${encodeURIComponent(query)}`);
        return response.data;
    } catch (err) {
        throw normalizeApiError(err, 'Failed to search issues');
    }
}

export async function getSingleIssue(id) {
    try {
        const response = await Api.get(`issues/${id}`);
        return response.data;
    } catch (err) {
        throw normalizeApiError(err, 'Failed to fetch issue');
    }
}

export async function getIssueRepresentativeConnect(id) {
    try {
        const response = await Api.get(`issues/${id}/representative-connect`);
        return response.data;
    } catch (err) {
        throw normalizeApiError(err, 'Failed to load representative connect options');
    }
}

export async function getIssueRepresentativeNotifications(id) {
    try {
        const response = await Api.get(`issues/${id}/representative-notifications`);
        return response.data;
    } catch (err) {
        throw normalizeApiError(err, 'Failed to load representative notifications');
    }
}

export async function sendIssueRepresentativeEmails(id, payload) {
    try {
        const response = await Api.post(`issues/${id}/representative-notifications`, payload);
        return response.data;
    } catch (err) {
        throw normalizeApiError(err, 'Failed to send representative emails');
    }
}

export async function createIssueWhatsAppShare(id, payload) {
    try {
        const response = await Api.post(`issues/${id}/whatsapp-share`, payload);
        return response.data;
    } catch (err) {
        throw normalizeApiError(err, 'Failed to create WhatsApp share link');
    }
}

export async function revokeIssueShare(id, shareId) {
    try {
        const response = await Api.post(`issues/${id}/shares/${shareId}/revoke`);
        return response.data;
    } catch (err) {
        throw normalizeApiError(err, 'Failed to revoke share link');
    }
}

export async function getSharedIssue(token) {
    try {
        const response = await Api.get(`issues/shared/${encodeURIComponent(token)}`);
        return response.data;
    } catch (err) {
        throw normalizeApiError(err, 'Failed to load shared complaint');
    }
}

export async function updateIssue(id, updates) {
    try {
        const payload = toIssuePayload(updates);
        const response = await Api.patch(`issues/${id}`, payload);
        return response.data;
    } catch (err) {
        throw normalizeApiError(err, 'Failed to update issue');
    }
}

export async function updateIssueStatus(id, status) {
    try {
        const response = await Api.patch(`issues/${id}/status`, { status });
        return response.data;
    } catch (err) {
        throw normalizeApiError(err, 'Failed to update issue status');
    }
}

export async function deleteIssue(id) {
    try {
        const response = await Api.delete(`issues/${id}`);
        return response.data;
    } catch (err) {
        throw normalizeApiError(err, 'Failed to delete issue');
    }
}

export async function upvoteIssue(id) {
    try {
        const response = await Api.post(`issues/${id}/upvote`, {});
        return response.data;
    } catch (err) {
        throw normalizeApiError(err, 'Failed to toggle upvote');
    }
}
