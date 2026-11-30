import { createBrowserRouter } from "react-router";
import Login from "../features/auth/pages/Login";
import Register from "../features/auth/pages/Register";
import ForgotPassword from "../features/auth/components/ForgotPassword";
import ResetPassword from "../features/auth/pages/ResetPassword";
import Home from "../pages/Home";
import Issue from "../features/issues/pages/Issue";
import Admin from "../features/admin/pages/Admin";
import UserDashboard from "../features/dashboard/pages/UserDashboard";
import SharedComplaint from "../features/issues/pages/SharedComplaint";

const router = createBrowserRouter([
    {
        path: "/",
        element: <Home />
    },
    {
        path: "/dashboard",
        element: <UserDashboard />
    },
    {
        path: "/issues",
        element: <Issue />
    },
    {
        path: "/shared-complaints/:token",
        element: <SharedComplaint />
    },
    {
        path: "/admin",
        element: <Admin />
    },
    {
        path: "/login",
        element: <Login />
    },
    {
        path: "/register",
        element: <Register />
    },
    {
        path: "/forgot-password",
        element: <ForgotPassword />
    },
    {
        path: "/reset-password",
        element: <ResetPassword />
    }
]);

export default router;
