import axios from 'axios';
import { normalizeApiError } from '../../../utils/api-error.utils';

const API_URL = axios.create({
    baseURL: import.meta.env.VITE_URL || 'http://localhost:3000/api/',
    withCredentials: true,
});

export const getStoredAccessToken = () => {
    const raw = localStorage.getItem('token');
    if (!raw) return null;
    try {
        const parsed = JSON.parse(raw);
        return typeof parsed === 'string' ? parsed : raw;
    } catch {
        return raw;
    }
};

API_URL.interceptors.request.use((config) => {
    const token = getStoredAccessToken();
    if (token) {
        config.headers.Authorization = `Bearer ${token}`;
    }
    if (!config.headers['Content-Type']) {
        config.headers['Content-Type'] = 'application/json';
    }
    return config;
});

export async function registerUser(name, email, password, role){
    try{
        const res = await API_URL.post('auth/register', { name, email, password, role });
        if(res.data?.token || res.data?.accessToken){
            const token = res.data.token || res.data.accessToken;
            localStorage.setItem('token', JSON.stringify(token));
        }
        return res.data;
    }catch(err){
        throw normalizeApiError(err, 'Registration failed');
    }
}

export async function loginUser(email, password){
    try{
        const res = await API_URL.post('auth/login', { email, password });
        if(res.data?.token || res.data?.accessToken){
            const token = res.data.token || res.data.accessToken;
            localStorage.setItem('token', JSON.stringify(token));
        }
        return res.data;
    }catch(err){
        throw normalizeApiError(err, 'Login failed');
    }
}

export async function logoutUser(){
    try{
        await API_URL.post('auth/logout', {});
        localStorage.removeItem('token');
        return {
            user: null,
            token: null,
            isAuthenticated: false
        };
    }catch(err){
        localStorage.removeItem('token');
        throw normalizeApiError(err, 'Logout failed');
    }
}

export async function getUser(){
    try{
        const res = await API_URL.get('auth/me');
        return res.data;
    }catch(err){
        throw normalizeApiError(err, 'Unable to fetch user profile');
    }
}

export async function forgotPassword(email){
    try{
        const res = await API_URL.post('auth/forgot-password', { email });
        return res.data;
    }catch(err){
        throw normalizeApiError(err, 'Unable to process password reset request');
    }
}

export async function resetPassword(token, password){
    try{
        const res = await API_URL.post('auth/reset-password', { token, password });
        return res.data;
    }catch(err){
        throw normalizeApiError(err, 'Unable to reset password');
    }
}
