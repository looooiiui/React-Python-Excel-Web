import { Navigate, useLocation } from "react-router-dom";
import { useState, useEffect } from 'react';
import { useLogto } from '@logto/react';
import CONSTPARAM from "../../Core/CONST/CONST";
import { DebugTool } from "../DebugTool/DebugTool";

function AuthRoute({ children, requireAdmin = false }) {
  const { pathname } = useLocation();
  const loc = useLocation();
  const LOGINURL = CONSTPARAM.LOGINURL;
  const { isAuthenticated, getIdTokenClaims, fetchUserInfo } = useLogto();

  const [userClaims, setUserClaims] = useState(null);
  const [userLoading, setUserLoading] = useState(true);

  useEffect(() => {
    const fetchClaims = async () => {
      if (isAuthenticated) {
        const claims = await getIdTokenClaims();
        setUserClaims(claims);
      } else {
        setUserClaims(null);
      }
      setUserLoading(false);
    };
    fetchClaims();
  }, [isAuthenticated, getIdTokenClaims, fetchUserInfo]);

  const getUserId = () => {
    const res = pathname.match(/\/user\/([\w]+)/);
    return res ? res[1] : null;
  };
  const userId = getUserId();

  if(userLoading){
    DebugTool.debugLog("路由拦截：正在异步读取idTokenClaims");
    return children;
  }
  

  DebugTool.debugLog("路由拦截: 当前登录状态: " + isAuthenticated);

  if (!isAuthenticated) {
    DebugTool.debugLog("路由拦截: 拦截预跳转网页: " + CONSTPARAM.LOGINURL + " 拦截原因: 未登录");
    return <Navigate to={LOGINURL} state={{ from: loc.pathname }} replace />;
  }

  const logtoUser = userClaims;
  DebugTool.debugLog("路由拦截: 当前登录ID: " + logtoUser.sub);

  // 管理员校验，后续去logto后台给用户添加roles claim
  const isAdmin = logtoUser?.roles?.includes('admin') ?? false;
  DebugTool.debugLog("路由拦截: 当前获得信息: " + JSON.stringify(logtoUser));
  if (requireAdmin && !isAdmin) {
    DebugTool.debugLog("路由拦截: 拦截预跳转网页: " + CONSTPARAM.LOGINURL + " 拦截原因: 不是管理员");
    return <Navigate to={LOGINURL} state={{ from: loc.pathname }} replace />;
  }

  if (userId != null) {
    if (userId !== logtoUser.sub) {
      DebugTool.debugLog("路由拦截: 登录ID与当前记录已登录ID不符");
      return <Navigate to={LOGINURL} state={{ from: loc.pathname }} replace />;
    }
  }

  return children;
}

export default AuthRoute;
