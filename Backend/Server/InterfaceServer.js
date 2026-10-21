/**
 * @file InterfaceServer.js
 * @description 接口网关服务（API Gateway / 统一入口）
 *
 * 【核心定位】
 * 前端所有请求只打到本网关（端口 5001），由本网关负责：
 *   1. 统一 API 入口：按 URL 前缀识别目标微服务，并转发请求；
 *   2. 服务发现：通过 Nacos 注册中心动态获取各微服务的真实 IP:端口，
 *      不写死后端地址，后端扩容/下线无需改网关代码；
 *   3. 负载均衡：内置"加权随机"算法，从某服务的多个实例中挑选一个转发；
 *   4. 容错：后端连接失败时统一返回错误 JSON，避免网关进程崩溃；
 *   5. 跨域资源策略：给所有代理响应追加 CORP 头，解决浏览器 COEP
 *      安全策略拦截内嵌图片（Cross-Origin-Resource-Policy）的问题。
 *
 * 【整体请求流程】
 *   浏览器 →(1)→ 中间件(helmet/cors/morgan) →(2)→ 前缀路由匹配
 *   →(3)→ hostServiceMap 前缀→服务名 →(4)→ serverCache 取实例列表
 *   →(5)→ pickWeightInstance 加权随机选一个实例 →(6)→ proxy.web 转发
 *   →(7)→ 微服务处理并返回 →(8)→ 网关追加 CORP 头后回给浏览器
 *
 * 【服务发现双通道机制】
 *   通道一（推送）：naming.subscribe 订阅服务实例变更，有变动实时回调更新缓存；
 *   通道二（轮询）：每 5 秒调用 Nacos OpenAPI 全量拉取实例并强制覆盖缓存，
 *                  作为推送丢失时的兜底，保证缓存最终一致。
 *
 * @author 
 * @date 2024-06-10
 */

const express       = require('express');
const cors          = require('cors');
const helmet        = require('helmet');
const morgan        = require('morgan');
const http          = require('http');
const httpProxy     = require('http-proxy');
const app = express();
const port = 5001;                                   // 网关对外监听端口，前端统一访问 127.0.0.1:5001

//=======================自定义工具===============================
// DebugTool：调试日志工具（内部为带"测试工具: "前缀的 console.log，受 isDebug 开关控制）
const { DebugTool }     = require('../../src/Util/DebugTool/DebugTool');
//===============================================================
// CONSTPARAM：全局常量类，集中存放 Nacos 地址、服务名、IP 等配置，
// 改动统一在这里改，避免散落各处
const { CONSTPARAM }    = require("./Core/CONST/CONST");
const axios = require("axios");                      // 用于定时轮询 Nacos OpenAPI

// 全局中间件，按顺序先于所有路由执行：
// helmet —— 设置一系列安全响应头（CSP 等），防常见 Web 攻击；
// cors   —— 放开跨域限制（开发演示环境全开放）；
// morgan —— 请求日志中间件，"dev" 模式打印简短请求日志
app.use(helmet());
app.use(cors());
app.use(morgan("dev"));

//=================Nacos服务初始化==================
// Nacos 官方 SDK 客户端：
//   NacosConfigClient —— 配置中心客户端，用于读取 YAML 配置（本项目仅启动时读取打印）；
//   NacosNamingClient —— 注册中心客户端，用于服务注册、服务发现/订阅
const { NacosConfigClient, NacosNamingClient } = require("nacos");
const yaml = require("js-yaml");                     // 将 Nacos 配置中心返回的 YAML 字符串解析为 JS 对象

/**
 * 服务实例缓存表（核心数据结构）
 * key   ：服务名（如 "Login-Server"）
 * value ：该服务当前可用的实例数组，每项为 Nacos 实例对象 { ip, port, weight, healthy, enabled ... }
 * 所有路由转发都从这里取实例，由"订阅推送 + 定时轮询"两条通道共同维护
 */
const serverCache = new Map();   // 可以使用的实例

/** 需要被发现/转发的业务微服务清单，启动后逐个从 Nacos 拉取实例 */
const serviceList = [
    "Login-Server", 
    "Info-Server", 
    "Ai-Server",
    "Article-Server", 
    "Training-Server", 
    "Resource-Server", 
    "Projection-Server"
];

/**
 * 请求前缀 → 微服务名 映射表（网关路由核心）
 * 前端请求 URL 的第一段路径（如 /api/xxx 中的 api）作为 key，
 * 网关据此决定把请求转发给哪个微服务：
 *   /api         → Login-Server      登录相关
 *   /info        → Info-Server       信息/资讯相关
 *   /aiAssistant → Ai-Server         AI 助手相关
 *   /article     → Article-Server    文章相关
 *   /train       → Training-Server   培训相关
 *   /resource    → Resource-Server   资源相关
 *   /project     → Projection-Server 投影/成果展示相关
 * 新增微服务时：1) 加入 serviceList 以便订阅发现；2) 在此补充前缀映射。
 */
const hostServiceMap = {
    "api"                   : "Login-Server",
    "info"                  : "Info-Server",
    "aiAssistant"           : "Ai-Server",
    "article"               : "Article-Server",
    "train"                 : "Training-Server",
    "resource"              : "Resource-Server",
    "project"               : "Projection-Server"
};

/** 配置中心标识：DATA_ID 配置名 / GROUP 分组名，用于 getNacosConfig 拉取配置 */
const DATA_ID = "INTERFACE";
const GRUOP = "DEFAULT_GROUP";
// 配置中心客户端：连接 Nacos 的配置中心（namespace 用 public 公共命名空间）
const configClient = new NacosConfigClient({
    serverAddr: CONSTPARAM.NACOSURL,                 // 127.0.0.1:8848
    namespace: "public"
});

/**
 * 反向代理服务器实例（http-proxy 库）
 *   agent: keepAlive:false —— 不复用 TCP 连接，每请求短连接，避免后端连接堆积；
 *   timeout / proxyTimeout: 60000 —— 转发超时上限 60 秒，防止请求无限挂起
 */
const proxy = httpProxy.createProxyServer({
    agent: new http.Agent({ keepAlive: false }),
    timeout: 60000,
    proxyTimeout: 60000
});

/** 捕获代理转发失败事件，统一返回错误 JSON 并结束响应，防止未捕获异常导致网关进程崩溃 */
proxy.on("error", (err, req, res) => {
    res.end(JSON.stringify({
        data: -1,
        code: 12,
        msg: "后端服务连接失败"
    }));
});

/** 拦截所有代理返回的响应，统一追加跨域资源策略头（解决页面 COEP 策略拦截内嵌图片的问题） */
proxy.on("proxyRes", (proxyRes, req, res) => {
    // 关键头，解决页面COEP拦截内嵌图片
    res.setHeader("Cross-Origin-Resource-Policy", "cross-origin");
});

/**
 * 从 Nacos 配置中心拉取配置（YAML 文本 → JS 对象）
 * 目前仅在服务启动时调用一次并打印，供调试确认配置中心连通性；
 * 网关实际运行逻辑（如转发目标、超时、COEP 头）均为代码内写死，不依赖该配置。
 */
async function getNacosConfig() {
    const raw = await configClient.getConfig(DATA_ID, GRUOP);
    // 转换为Js对象
    const cfg = yaml.load(raw);
    return cfg;
}

/** 注册中心客户端：把"网关自己"注册进 Nacos，供其他服务发现；logger 置空避免刷日志 */
const naming = new NacosNamingClient({
    serverList: CONSTPARAM.NACOSURL,                 // 127.0.0.1:8848
    namespace: "public",
    logger: {
        info:   () => {},
        warn:   () => {},
        error:  () => {},
        debug:  () => {}
    }
});

// ============== Nacos订阅函数 =================
/**
 * @param {string} serviceName 微服务名称
 * @description 订阅指定服务在 Nacos 上的实例变更事件（推送通道）。
 * 任一实例上线/下线/失活，SDK 都会回调此函数，网关据此实时更新 serverCache：
 *   1. 只保留 healthy=true 且 enabled=true 的实例（过滤失活与手动下线的）；
 *   2. 用过滤结果覆盖 serverCache 中该服务的记录；
 *   3. 打印本次变更摘要，方便排查"为什么某个服务不可用"。
 */
async function subscribeService(serviceName) {
    await naming.subscribe(serviceName, (instances) => {
        // 过滤下线实例与不健康实例
        const onlineInstances = instances.filter(instance => instance.healthy === true && instance.enabled === true);
        serverCache.set(serviceName, onlineInstances);
        let instanceHost = "无可用实例";
        if (Array.isArray(onlineInstances) && onlineInstances.length > 0) {
            instanceHost = `${onlineInstances[0].ip}:${onlineInstances[0].port}`;
        }
        DebugTool.debugLog(`服务[${serviceName}]实例变更: ${instanceHost}`);
        DebugTool.debugLog(`当前服务[${serviceName}]缓存实例列表: ${JSON.stringify(onlineInstances)}`);
    });
}

// ============= 负载选取节点 ==============
/**
 * @param {Array} instances Nacos服务实例列表
 * @returns {object|null} 选中的服务实例，无可用实例返回null
 * @description 加权随机负载均衡算法，根据实例权重选择目标节点
 *
 * 【算法原理】
 *   把每个实例的权重当作"区间长度"，在 [0, 总权重) 上随机落一个点，
 *   点落在哪个实例的区间内就选哪个。权重越大，区间越长，被选中的概率越高。
 *
 * 【执行步骤】
 *   1. 空列表直接返回 null；
 *   2. 再次过滤 healthy && enabled，确保绝不选中不可用实例；
 *   3. 累加全部实例权重得到 totalWeight；
 *   4. 生成 [0, totalWeight) 的随机数 randomWeight；
 *   5. 逐个实例减去其权重，randomWeight 减到 ≤0 时即为命中实例；
 *   6. 兜底返回列表第一个实例。
 *
 * 【注意】总权重与遍历均基于传入的原始 instances 计算；当前调用方（路由层）
 * 传入的是 serverCache 中已过滤过的健康实例，因此不会选中不可用实例。
 */
function pickWeightInstance(instances) {
    if (!instances || instances.length === 0) { 
        return null; 
    }
    // 第二次过滤
    const validInstances = instances.filter(instance => instance.healthy === true && instance.enabled === true);
    if (validInstances.length === 0) {
        return null;
    }
    // 计算总权重
    let totalWeight = instances.reduce((sum, instance) => sum + (instance.weight || 1), 0);
    // 随机选择一个权重值
    let randomWeight = Math.random() * totalWeight;
    for (let instance of instances) {
        randomWeight -= (instance.weight || 1);
        if (randomWeight <= 0) {
            return instance;
        }
    }
    return instances[0];
}

/** 启动初始化（IIFE）：等 SDK 就绪后 → 注册网关自身 → 订阅全部业务服务 */
(async () => {
    await naming.ready()
    // 注册接口服务：服务名取常量 INTERFACESERVER(Interface-Server)，
    // ip 取 CONNECTIP(127.0.0.1)，port 固定 5001；ephemeral:false 表示持久实例
    await naming.registerInstance(
        CONSTPARAM.INTERFACESERVER,
        { 
            ip: CONSTPARAM.CONNECTIP, 
            port: 5001,
            ephemeral: false,
        },
    );
    // 订阅服务实例变更：对 serviceList 中每个服务建立推送订阅
    for (const serviceName of serviceList) {
        await subscribeService(serviceName);
    }
})()

/**
 * 5秒定时全量刷新所有服务实例缓存（轮询兜底通道）
 * 为什么需要它：SDK 订阅推送偶尔可能丢事件/未触发，为保证缓存可靠，
 * 网关每 5 秒直接调 Nacos OpenAPI 重新拉取全量实例并强制覆盖 serverCache。
 * getAllInstances 拿到的是原始实例（含手动下线 enabled=false、不健康 healthy=false），
 * 因此要再次过滤：只保留 enabled=true 且 healthy=true 的实例。
 */
setInterval(async () => {
    for (const serviceName of serviceList) {
        try {
            // getAllInstances：获取该服务全部原始实例（包含 enabled=false 手动下线、不健康实例）
            const allRawInstances = await axios.get(`http://${CONSTPARAM.NACOSURL}/nacos/v1/ns/instance/list?serviceName=${serviceName}`)
            // DebugTool.debugLog(`${JSON.stringify(allRawInstances)}`);
            const nacosData = allRawInstances.data;
            const hostList = nacosData.hosts || [];
            // 过滤：只保留手动上线 + 健康的实例
            const validOnlineInstances = hostList.filter(ins => ins.enabled === true && ins.healthy === true); 
            // 强制覆盖本地缓存，不管SDK推送有没有执行
            serverCache.set(serviceName, validOnlineInstances);
            DebugTool.debugLog(`[定时刷新] ${serviceName} 原始实例总数:${hostList.length} 有效可用实例:${validOnlineInstances.length}`);
        } catch (err) {
            DebugTool.debugLog(`[定时刷新异常] ${serviceName} 获取实例失败:`, err);
        }
    }
}, 5000);

/**
 * 路由代理（网关核心转发逻辑）
 * 匹配所有 "/<前缀>/..." 形式的请求，流程：
 *   1. 取出 URL 第一段作为 servicePrefix（如 api / article）；
 *   2. 在 hostServiceMap 中查找前缀对应的服务名：
 *        - 查不到 → 返回"服务前缀未注册"错误 JSON（HTTP 200 + 业务错误码
 *          CONSTPARAM.WEBEXISTERROR=404，语义为"目标不存在/未找到"）；
 *   3. 从 serverCache 取该服务实例列表，用加权随机算法选中一个实例；
 *        - 无可用实例 → 返回"服务实例未找到"错误 JSON（同样用 WEBEXISTERROR=404，
 *          与"前缀未注册"共用同一错误码，靠 data 字段（11 / 12）区分具体场景）；
 *   4. 拼出目标地址 http://ip:port，通过 http-proxy 转发，changeOrigin:true
 *      把 Host 头改写为目标地址，避免后端做域名校验时拒绝；
 *   5. 每次转发单独传 target，不做代理初始化时的 URL 校验绑定。
 */

app.use("/:servicePrefix/", (req, res, next) => {
    const servicePrefix = req.params.servicePrefix;   // URL 第一段路径（前缀）
    const serviceName = hostServiceMap[servicePrefix];
    if (!serviceName) return res.status(200).json({ 
        "msg": "服务前缀未注册",
        "code": CONSTPARAM.WEBEXISTERROR,
        "data": 11
    });
    
    const instances = serverCache.get(serviceName) || [];   // 该服务当前可用实例列表
    const instance = pickWeightInstance(instances);         // 加权随机选一个实例
    if (!instance) {
        return res.status(200).json({ 
            "msg": "服务实例未找到",
            "code": CONSTPARAM.WEBEXISTERROR,
            "data": 12
        });
    }
    const targetUrl = `http://${instance.ip}:${instance.port}`;   // 目标微服务地址
    DebugTool.debugLog(`代理请求到服务[${serviceName}]实例: ${targetUrl}`);
    // 用完整原始 URL 重写转发路径（保持 /前缀/子路径 结构，后端才能正确路由）；
    // 这里 replace 的 "^" 是普通字符串，在 originalUrl 中不存在，等效于不替换，
    // 效果上即 req.url = req.originalUrl，转发路径与浏览器请求一致
    req.url = req.originalUrl.replace("^", `/${servicePrefix}`);
    req.headers.connection = "close";    // 与代理 keepAlive:false 配套，短连接不复用
    // 动态转发目标，每次请求单独传 target，无初始化URL校验问题
    proxy.web(req, res, {
        target: targetUrl,
        changeOrigin: true
    });
})

/** 启动监听：网关在 5001 端口对外提供服务，启动时打印运行状态并拉取一次配置中心数据验证连通性 */
app.listen(port, async () => {
    DebugTool.debugLog("接口后端运行中");
    var test = await getNacosConfig();
    DebugTool.debugLog("后端调取: " + JSON.stringify(test));
});
