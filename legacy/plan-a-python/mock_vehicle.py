# mock_vehicle.py
# 全部数据均为 Mock 数据，仅用于演示与评测，禁止抓取第三方平台内容。
# 数值自洽说明：
#   电池总容量 60 kWh，SOC 62% -> 剩余电量 37.2 kWh
#   基础电耗 13.4 kWh/100km（不含空调/座椅加热等附加负载）
#   基础续航 = 37.2 / 13.4 * 100 = 277.6 km，取整 278 km
#   附加负载折算：按平均车速 45 km/h，附加电耗 = 功率(kW) * (100/45) kWh/100km
#   空调制热 1.2 kW -> 附加 2.67 kWh/100km；省电方案（座椅 0.08 + 方向盘 0.05 + 空调低风 0.15 = 0.28 kW）-> 附加 0.62
#   因此纯空调方案续航约 232 km，省电方案约 265 km，比纯空调多保约 33 km。

BATTERY_KWH = 60.0
BASE_CONSUMPTION_KWH_PER_100KM = 13.4
AVG_SPEED_KMH = 45.0

# 各负载额定功率（kW），Mock 固定值
POWER = {
    "ac_heating": 1.20,       # 空调制热
    "ac_cooling": 0.90,       # 空调制冷
    "ac_fan_low": 0.15,       # 空调低风（仅送风/低功率维持）
    "seat_heating": 0.08,     # 座椅加热（单座）
    "steering_heating": 0.05, # 方向盘加热
    "purifier": 0.06,         # 空气净化器
    "fan": 0.04,              # 通风风扇
}

# 座椅加热分座（第 5.2.23 步）：座位键 -> 中文名；加热按座位独立开关，功率按座位 0.08 kW 累加。
SEAT_NAMES = {"driver": "主驾", "passenger": "副驾", "rear_left": "后排左",
              "rear_mid": "后排中", "rear_right": "后排右"}

# 车窗分窗（第 5.2.24 步）：窗键 -> 中文名；四扇窗各自独立开关。主驾窗 = 左前窗，副驾窗 = 右前窗。
WINDOW_NAMES = {"front_left": "主驾窗", "front_right": "副驾窗",
                "rear_left": "后排左窗", "rear_right": "后排右窗"}

# 导航目的地（Mock）：名称 -> （距离 km，预计分钟）。路线为示意折线，不调用真实地图。
NAV_DESTINATIONS = {
    "合肥南站": (12, 25),
    "合肥新桥机场": (28, 40),
    "新桥机场": (28, 40),
    "机场": (28, 40),
    "大众智能电动汽车中心": (18, 32),
    "大众中心": (18, 32),
    "合肥大学": (3, 8),
    "充电站": (5, 12),
    "附近充电站": (5, 12),
}

# 导航目的地在示意地图上的坐标（SVG 300x200，起点固定 (20,180)）
NAV_COORDS = {
    "合肥南站": (260, 40),
    "合肥新桥机场": (280, 30),
    "新桥机场": (280, 30),
    "机场": (280, 30),
    "大众智能电动汽车中心": (220, 60),
    "大众中心": (220, 60),
    "合肥大学": (90, 150),
    "充电站": (150, 110),
    "附近充电站": (150, 110),
}

def route_for(dest):
    """按目的地生成示意路线：起点 (20,180) -> 中间点 -> 目的地坐标，终点即圆点位置。"""
    x, y = NAV_COORDS.get(dest, (260, 40))
    return [[20, 180], [80, 140], [140, 120], [200, 80], [x, y]]

# 工具注册表（L2 域扩展）：工具名 -> 域标签 / 功率 / 说明。12 月 2 日培训公布官方工具清单后只需增删条目。
TOOL_REGISTRY = {
    "set_ac": {"domain": "温控", "power_kw": 1.20, "desc": "空调制热/制冷"},
    "set_ac_low": {"domain": "温控", "power_kw": 0.15, "desc": "空调低风"},
    "ac_off": {"domain": "温控", "power_kw": 0.0, "desc": "关闭空调"},
    "seat_heating_on": {"domain": "温控", "power_kw": 0.08, "desc": "座椅加热开"},
    "seat_heating_off": {"domain": "温控", "power_kw": 0.0, "desc": "座椅加热关"},
    "steering_heating_on": {"domain": "温控", "power_kw": 0.05, "desc": "方向盘加热开"},
    "steering_heating_off": {"domain": "温控", "power_kw": 0.0, "desc": "方向盘加热关"},
    "purifier_on": {"domain": "空气", "power_kw": 0.06, "desc": "空气净化开"},
    "purifier_off": {"domain": "空气", "power_kw": 0.0, "desc": "空气净化关"},
    "set_ventilation": {"domain": "空气", "power_kw": 0.0, "desc": "通风模式"},
    "window_open": {"domain": "车身", "power_kw": 0.0, "desc": "开窗"},
    "window_close": {"domain": "车身", "power_kw": 0.0, "desc": "关窗"},
    "lights_on": {"domain": "车身", "power_kw": 0.0, "desc": "开灯（前后全开）"},
    "lights_off": {"domain": "车身", "power_kw": 0.0, "desc": "关灯（前后全关）"},
    "front_lights_on": {"domain": "车身", "power_kw": 0.0, "desc": "开前车灯"},
    "front_lights_off": {"domain": "车身", "power_kw": 0.0, "desc": "关前车灯"},
    "rear_lights_on": {"domain": "车身", "power_kw": 0.0, "desc": "开后车灯"},
    "rear_lights_off": {"domain": "车身", "power_kw": 0.0, "desc": "关后车灯"},
    "volume_set": {"domain": "娱乐", "power_kw": 0.0, "desc": "音量设置"},
    "play_music": {"domain": "娱乐", "power_kw": 0.0, "desc": "播放音乐"},
    "next_track": {"domain": "娱乐", "power_kw": 0.0, "desc": "下一首"},
    "prev_track": {"domain": "娱乐", "power_kw": 0.0, "desc": "上一首"},
    "pause_music": {"domain": "娱乐", "power_kw": 0.0, "desc": "暂停音乐"},
    "navigate": {"domain": "导航", "power_kw": 0.0, "desc": "导航"},
    "get_route": {"domain": "导航", "power_kw": 0.0, "desc": "查路线（不开始导航，故障时替代路径）"},
    "call": {"domain": "通讯", "power_kw": 0.0, "desc": "打电话"},
    "set_mode": {"domain": "模式", "power_kw": 0.0, "desc": "切换模式"},
    "get_weather": {"domain": "天气", "power_kw": 0.0, "desc": "查天气"},
    "get_restaurants": {"domain": "餐饮", "power_kw": 0.0, "desc": "查附近餐饮"},
    "order_restaurant": {"domain": "餐饮", "power_kw": 0.0, "desc": "点餐"},
    "get_movies": {"domain": "影片", "power_kw": 0.0, "desc": "查影片"},
    "select_seat": {"domain": "选座", "power_kw": 0.0, "desc": "选座"},
    "find_charging": {"domain": "充电", "power_kw": 0.0, "desc": "找充电站"},
    "ac_dehumidify": {"domain": "温控", "power_kw": 0.15, "desc": "空调除湿"},
}

# 音乐播放列表（Mock，第 4.10 步：tang 点名的四首歌；只有曲目名字，没有真实音频文件，
# 播不出原唱是事实——前端用 Web Audio 按主旋律大致音高演奏旋律演示，非原唱录音。
# 时长为展示用约数。原唱需用户自备音频或联网音乐服务，不要把版权音频放进提交包。）
PLAYLIST = [
    {"name": "孤勇者", "duration": "4:17", "tag": "孤勇者"},
    {"name": "向云端", "duration": "4:09", "tag": "向云端"},
    {"name": "小苹果", "duration": "3:31", "tag": "小苹果"},
    {"name": "如果爱忘了", "duration": "4:16", "tag": "如果爱忘了"},
]

# ---- 第 5 步：新域 Mock 数据（10 个域，全部 Mock，不抓取第三方内容）----
# 域清单（10 个）：温控车控 / 导航 / 音乐娱乐 / 天气 / 餐饮 / 影片 / 选座 / 充电 / 空气健康 / 通讯
DOMAINS = ["温控车控", "导航", "音乐娱乐", "天气", "餐饮", "影片", "选座", "充电", "空气健康", "通讯"]
WEATHER = {"合肥": {"city": "合肥", "condition": "小雨", "temp_c": 18, "humidity": 78, "wind": "东北风 2 级"},
           "合肥南站": {"city": "合肥南站", "condition": "小雨", "temp_c": 18, "humidity": 78, "wind": "东北风 2 级"},
           "合肥新桥机场": {"city": "合肥新桥机场", "condition": "小雨", "temp_c": 17, "humidity": 80, "wind": "东北风 3 级"},
           "合肥大学": {"city": "合肥大学", "condition": "多云", "temp_c": 19, "humidity": 70, "wind": "东北风 2 级"}}
RESTAURANTS = [
    {"order": 1, "name": "老乡鸡", "dish": "肥西老母鸡汤", "price": 28, "distance_km": 1.2},
    {"order": 2, "name": "徽菜馆", "dish": "臭鳜鱼", "price": 58, "distance_km": 2.5},
    {"order": 3, "name": "沙县小吃", "dish": "扁肉拌面", "price": 15, "distance_km": 0.8},
    {"order": 4, "name": "粥铺", "dish": "红枣小米粥", "price": 12, "distance_km": 1.0},
    {"order": 5, "name": "川菜馆", "dish": "水煮鱼", "price": 48, "distance_km": 3.1},
]
MOVIES = [
    {"order": 1, "name": "星际穿越（重映）", "time": "19:30", "price": 39},
    {"order": 2, "name": "哪吒之魔童闹海", "time": "20:10", "price": 35},
    {"order": 3, "name": "唐探 1900", "time": "21:00", "price": 42},
]
# SUV 五座（第 5.2.10 步，tang 纠正：比赛用车是 SUV，总共 5 个座位，
# 不是影厅 5 排×6 座）：前排 2 座（主驾、副驾）+ 后排 3 座（左、中、右）；
# 主驾有人开车，已占用，选座时排除。偏好按“离车中间线多近”排。
CAR_SEATS = [
    {"name": "主驾", "row": "前排", "tags": ["靠窗"], "occupied": True},
    {"name": "副驾", "row": "前排", "tags": ["靠窗"], "occupied": False},
    {"name": "后排左", "row": "后排", "tags": ["靠窗"], "occupied": False},
    {"name": "后排中", "row": "后排", "tags": ["靠中间"], "occupied": False},
    {"name": "后排右", "row": "后排", "tags": ["靠窗"], "occupied": False},
]
SEAT_PREF_ORDER = {
    "中间": ["后排中", "后排左", "后排右", "副驾"],
    "靠窗": ["副驾", "后排左", "后排右"],
    "靠过道": ["后排左", "后排右", "副驾"],
}


def free_seats(pref="中间", count=2):
    """按偏好找车里空着的座位：先算出具体座位（代码算，模型只出意图和参数）。"""
    _by_name = {s["name"]: s for s in CAR_SEATS}
    _order = SEAT_PREF_ORDER.get(pref, SEAT_PREF_ORDER["中间"])
    _picked = [n for n in _order if not _by_name[n]["occupied"]][:count]
    if len(_picked) < count:
        for s in CAR_SEATS:
            if not s["occupied"] and s["name"] not in _picked:
                _picked.append(s["name"])
            if len(_picked) >= count:
                break
    return _picked
CHARGING_STATIONS = [
    {"order": 1, "name": "大众中心充电站", "distance_km": 5, "fast": True, "price_per_kwh": 1.2},
    {"order": 2, "name": "合肥南站充电站", "distance_km": 12, "fast": True, "price_per_kwh": 1.5},
    {"order": 3, "name": "合肥大学充电桩", "distance_km": 3, "fast": False, "price_per_kwh": 0.9},
]

# 功率历史（第 4.9 步，tang 真机反馈第 7 条）：每次执行工具都记一个点
# {seq, label(工具中文名), power_kw(执行后总功率), range_km(执行后续航)}，
# 能耗页的曲线按这些真实操作点画，不再画凭空平滑的假曲线。内存里最多保留 50 个点。
# 注意：这是 Mock 状态的操作记录，不是真实车辆的实测数据，BUILD_REPORT 里如实写清。
POWER_HISTORY = []
_POWER_LABELS = {
    "set_ac": "调空调", "set_ac_low": "空调低风", "ac_off": "关空调",
    "seat_heating_on": "座椅加热开", "seat_heating_off": "座椅加热关",
    "steering_heating_on": "方向盘加热开", "steering_heating_off": "方向盘加热关",
    "purifier_on": "净化开", "purifier_off": "净化关",
    "set_ventilation": "换通风", "window_open": "开窗", "window_close": "关窗",
    "lights_on": "开灯", "lights_off": "关灯",
    "front_lights_on": "开前车灯", "front_lights_off": "关前车灯",
    "rear_lights_on": "开后车灯", "rear_lights_off": "关后车灯", "volume_set": "调音量",
    "play_music": "放音乐", "next_track": "下一首", "prev_track": "上一首",
    "pause_music": "暂停音乐", "navigate": "导航", "call": "打电话", "set_mode": "切模式",
}


def _record_power(state, tool):
    if not POWER_HISTORY:
        POWER_HISTORY.append({"seq": 1, "label": "初始状态", "power_kw": 0.0, "range_km": 278})
    POWER_HISTORY.append({"seq": len(POWER_HISTORY) + 1,
                          "label": _POWER_LABELS.get(tool, tool),
                          "power_kw": round(state.get("total_extra_power_kw", 0.0), 2),
                          "range_km": state.get("range_km", 278)})
    del POWER_HISTORY[:-50]


def set_planned(power_kw, label):
    """记下行程规划推荐方案的预测功率（第 4.9 步，特斯拉式实际 vs 预测）：
    能耗页灰线画这条预测线，彩线画实际执行功率历史。"""
    PLANNED["power_kw"] = power_kw
    PLANNED["label"] = label


PLANNED = {"power_kw": None, "label": ""}


def fresh_state():
    """返回一份全新的 Mock 车辆状态（dict，可 JSON 序列化）。"""
    PLANNED["power_kw"] = None
    PLANNED["label"] = ""
    return {
        "soc_percent": 62,
        "battery_kwh_total": BATTERY_KWH,
        "battery_kwh_remaining": 37.2,
        "range_km": 278,
        "speed_kmh": 0,
        "location": "合肥大学（Mock 位置）",
        "temp_inside_c": 18.0,
        "temp_outside_c": 6.0,
        "temp_target_c": 22.0,
        "ac_on": False,
        "ac_mode": "off",          # off / heating / cooling / fan
        "ac_power_kw": 0.0,
        "seat_heating_on": False,  # 汇总态：任一座椅加热开即 True；分座记在下面 seat_heat
        "seat_heating_power_kw": 0.0,
        # 第 5.2.23 步：座椅加热分座控制——五个座位各自独立（主驾/副驾/后排左/中/右），
        # 以前只有一个总开关，点主驾座椅五个座位全亮。seat_heating_on 是汇总态（任一开即 True）。
        "seat_heat": {"driver": False, "passenger": False, "rear_left": False,
                      "rear_mid": False, "rear_right": False},
        "steering_heating_on": False,
        "steering_heating_power_kw": 0.0,
        "purifier_on": False,
        "purifier_power_kw": 0.0,
        "ventilation": "closed",   # closed / fresh_air / recirculation
        "window_open": False,  # 汇总态：任一车窗开着即 True；分窗记在下面 windows
        # 第 5.2.24 步：车窗分窗控制——四扇窗各自独立（主驾/副驾/后排左/后排右），
        # 以前只有一个总开关，点一扇窗四扇全开。
        "windows": {"front_left": False, "front_right": False,
                    "rear_left": False, "rear_right": False},
        "lights_on": False,  # 汇总态：前灯或后灯任一亮着即为 True；前后分开记在下面两项
        "front_lights_on": False,
        "rear_lights_on": False,
        "volume_level": 50,        # 0-100，每格 10
        "music_playing": False,
        "mode": "未开启",          # 未开启 / 通勤模式 / 长途模式 / 儿童/过敏模式 / 停车休息模式
        "pm25_inside": 68,
        "pm25_outside": 142,
        "co2_ppm": 980,
        "voc_mg_m3": 0.42,
        "pollen_level": "高",
        "air_quality_inside": "良（轻度污染）",
        "air_quality_outside": "中度污染",
        "music": "未播放",
        "music_track_index": 0,
        "music_track": PLAYLIST[0]["name"],
        "navigation": "未开始导航",
        "nav_destination": "",
        "nav_distance_km": 0,
        "nav_eta_min": 0,
        "nav_route": [[20, 180], [80, 140], [140, 120], [200, 80], [260, 40]],
        "phone": "未通话",
        "total_extra_power_kw": 0.0,
        "consumption_kwh_per_100km": BASE_CONSUMPTION_KWH_PER_100KM,
        "weather": WEATHER["合肥"],
        "restaurant_list": RESTAURANTS,
        "last_restaurant": "",
        "movie": "",
        "seat": "",
        "charging": "",
    }

def _recalc(state):
    """根据当前附加负载重算总功率、电耗与续航。"""
    extra = (
        state["ac_power_kw"]
        + state["seat_heating_power_kw"]
        + state["steering_heating_power_kw"]
        + state["purifier_power_kw"]
    )
    state["total_extra_power_kw"] = round(extra, 2)
    added = extra * (100.0 / AVG_SPEED_KMH)
    cons = BASE_CONSUMPTION_KWH_PER_100KM + added
    state["consumption_kwh_per_100km"] = round(cons, 2)
    if cons > 0:
        state["range_km"] = int(round(state["battery_kwh_remaining"] / cons * 100))
    return state

def _apply_action(state, tool, params):
    """执行一个 Mock 车控动作，返回 (state, result_text)。不调用任何真实车辆/第三方接口。"""
    params = params or {}
    if tool == "set_ac":
        temp = max(16.0, min(32.0, float(params.get("temperature", state["temp_target_c"]))))
        mode = params.get("mode", "heating")
        state["temp_target_c"] = temp
        state["ac_on"] = True
        state["ac_mode"] = mode
        if mode == "heating":
            state["ac_power_kw"] = POWER["ac_heating"]
        elif mode == "cooling":
            state["ac_power_kw"] = POWER["ac_cooling"]
        else:
            state["ac_power_kw"] = POWER["ac_fan_low"]
        _recalc(state)
        return state, f"空调已设为{temp:g}度（{mode}），功率 {state['ac_power_kw']:.2f} kW，当前续航 {state['range_km']} km"
    if tool == "set_ac_low":
        temp = max(16.0, min(32.0, float(params.get("temperature", state["temp_target_c"]))))
        state["temp_target_c"] = temp
        state["ac_on"] = True
        state["ac_mode"] = "fan"
        state["ac_power_kw"] = POWER["ac_fan_low"]
        _recalc(state)
        return state, f"空调已调为低风 {temp:g} 度，功率 {state['ac_power_kw']:.2f} kW，当前续航 {state['range_km']} km"
    if tool == "ac_off":
        state["ac_on"] = False
        state["ac_mode"] = "off"
        state["ac_power_kw"] = 0.0
        _recalc(state)
        return state, "空调已关闭"
    if tool == "seat_heating_on":
        _seat = (params or {}).get("seat") or "driver"  # 不指明默认只开主驾（0.08 kW，省电方案的算法就是单座）
        _targets = list(state["seat_heat"]) if _seat == "all" else [_seat]
        for _s in _targets:
            state["seat_heat"][_s] = True
        state["seat_heating_on"] = any(state["seat_heat"].values())
        state["seat_heating_power_kw"] = POWER["seat_heating"] * sum(state["seat_heat"].values())
        _recalc(state)
        _names = "、".join(SEAT_NAMES[_s] for _s in _targets)
        return state, f"{_names}座椅加热已开启，功率 {POWER['seat_heating'] * len(_targets):.2f} kW"
    if tool == "seat_heating_off":
        _seat = (params or {}).get("seat") or "driver"
        _targets = list(state["seat_heat"]) if _seat == "all" else [_seat]
        for _s in _targets:
            state["seat_heat"][_s] = False
        state["seat_heating_on"] = any(state["seat_heat"].values())
        state["seat_heating_power_kw"] = POWER["seat_heating"] * sum(state["seat_heat"].values())
        _recalc(state)
        _names = "、".join(SEAT_NAMES[_s] for _s in _targets)
        return state, f"{_names}座椅加热已关闭"
    if tool == "steering_heating_on":
        state["steering_heating_on"] = True
        state["steering_heating_power_kw"] = POWER["steering_heating"]
        _recalc(state)
        return state, f"方向盘加热已开启，功率 {POWER['steering_heating']:.2f} kW"
    if tool == "steering_heating_off":
        state["steering_heating_on"] = False
        state["steering_heating_power_kw"] = 0.0
        _recalc(state)
        return state, "方向盘加热已关闭"
    if tool == "purifier_on":
        state["purifier_on"] = True
        state["purifier_power_kw"] = POWER["purifier"]
        state["pm25_inside"] = max(12, state["pm25_inside"] - 28)
        state["co2_ppm"] = max(650, state["co2_ppm"] - 120)
        state["air_quality_inside"] = "优" if state["pm25_inside"] <= 35 else "良"
        _recalc(state)
        return state, f"空气净化已开启，功率 {POWER['purifier']:.2f} kW，车内 PM2.5 降至 {state['pm25_inside']}"
    if tool == "purifier_off":
        state["purifier_on"] = False
        state["purifier_power_kw"] = 0.0
        _recalc(state)
        return state, "空气净化已关闭"
    if tool == "set_ventilation":
        mode = params.get("mode", "fresh_air")
        state["ventilation"] = mode
        names = {"fresh_air": "外循环新风", "recirculation": "内循环", "closed": "关闭通风"}
        return state, f"通风已设为{names.get(mode, mode)}"
    if tool == "window_open":
        _win = (params or {}).get("window") or "all"  # 不指明默认开全部（老行为：打开车窗 = 四扇全开）
        _targets = list(state["windows"]) if _win == "all" else [_win]
        for _w in _targets:
            state["windows"][_w] = True
        state["window_open"] = any(state["windows"].values())
        _names = "、".join(WINDOW_NAMES[_w] for _w in _targets)
        return state, f"{_names}已打开（Mock）"
    if tool == "window_close":
        _win = (params or {}).get("window") or "all"  # 不指明默认关全部
        _targets = list(state["windows"]) if _win == "all" else [_win]
        for _w in _targets:
            state["windows"][_w] = False
        state["window_open"] = any(state["windows"].values())
        _names = "、".join(WINDOW_NAMES[_w] for _w in _targets)
        return state, f"{_names}已关闭"
    if tool == "lights_on":
        state["front_lights_on"] = True
        state["rear_lights_on"] = True
        state["lights_on"] = True
        return state, "车灯已打开（前灯、后灯全开）"
    if tool == "lights_off":
        state["front_lights_on"] = False
        state["rear_lights_on"] = False
        state["lights_on"] = False
        return state, "车灯已关闭（前灯、后灯全关）"
    if tool == "front_lights_on":
        state["front_lights_on"] = True
        state["lights_on"] = True
        return state, "前车灯已打开，后车灯没动"
    if tool == "front_lights_off":
        state["front_lights_on"] = False
        state["lights_on"] = bool(state["rear_lights_on"])
        return state, "前车灯已关闭，后车灯没动"
    if tool == "rear_lights_on":
        state["rear_lights_on"] = True
        state["lights_on"] = True
        return state, "后车灯已打开，前车灯没动"
    if tool == "rear_lights_off":
        state["rear_lights_on"] = False
        state["lights_on"] = bool(state["front_lights_on"])
        return state, "后车灯已关闭，前车灯没动"
    if tool == "volume_set":
        v = int(params.get("level", state["volume_level"]))
        state["volume_level"] = max(0, min(100, v))
        return state, f"音量已调到 {state['volume_level']}"
    if tool == "play_music":
        name = params.get("name", "孤勇者")
        state["music"] = f"正在播放：{name}（Mock）"
        state["music_playing"] = True
        # 按歌名匹配曲目：歌名在请求里就播那首，匹配不到默认第 0 首（孤勇者）
        idx = 0
        for i, item in enumerate(PLAYLIST):
            if item.get("tag") in name or item["name"] in name:
                idx = i
                break
        state["music_track_index"] = idx
        state["music_track"] = PLAYLIST[idx]["name"]
        return state, state["music"]
    if tool == "next_track":
        state["music_track_index"] = (state["music_track_index"] + 1) % len(PLAYLIST)
        track = PLAYLIST[state["music_track_index"]]
        state["music_track"] = track["name"]
        state["music"] = f"正在播放：{track['name']}（Mock）"
        state["music_playing"] = True
        return state, state["music"]
    if tool == "prev_track":
        state["music_track_index"] = (state["music_track_index"] - 1) % len(PLAYLIST)
        track = PLAYLIST[state["music_track_index"]]
        state["music_track"] = track["name"]
        state["music"] = f"正在播放：{track['name']}（Mock）"
        state["music_playing"] = True
        return state, state["music"]
    if tool == "pause_music":
        state["music_playing"] = False
        state["music"] = "已暂停（Mock）"
        return state, "音乐已暂停"
    if tool == "navigate":
        dest = params.get("destination", "目的地")
        # 第 5.1 步问题 2（P0）：目的地不在 Mock 列表里不执行导航、不改状态、不套用合肥南站的 12 km。
        if dest not in NAV_DESTINATIONS:
            return state, f"目的地{dest}不在 Mock 列表里，未开始导航"
        dist, eta = NAV_DESTINATIONS[dest]
        state["nav_destination"] = dest
        state["nav_distance_km"] = dist
        state["nav_eta_min"] = eta
        state["navigation"] = f"导航至{dest}（Mock 路线，全程约 {dist} 公里，预计 {eta} 分钟）"
        state["nav_route"] = route_for(dest)
        return state, state["navigation"]
    if tool == "call":
        name = params.get("name", "联系人")
        state["phone"] = f"正在呼叫{name}（Mock，未真实拨号）"
        return state, state["phone"]
    if tool == "set_mode":
        mode = params.get("mode", "未开启")
        state["mode"] = mode
        return state, f"已切换到{mode}"
    if tool == "ac_dehumidify":
        state["ac_on"] = True
        state["ac_mode"] = "fan"
        state["ac_power_kw"] = POWER["ac_fan_low"]
        state["temp_target_c"] = 24.0
        _recalc(state)
        return state, "空调已开除湿（低风 24 度），功率 0.15 kW"
    if tool == "get_weather":
        city = params.get("city", "合肥")
        w = WEATHER.get(city) or WEATHER["合肥"]
        state["weather"] = w
        return state, f"{w['city']}天气：{w['condition']}，{w['temp_c']}°C，湿度 {w['humidity']}%，{w['wind']}（Mock）"
    if tool == "get_restaurants":
        state["restaurant_list"] = RESTAURANTS
        return state, "附近餐饮已列出（Mock，5 家）"
    if tool == "order_restaurant":
        name = params.get("name", "")
        state["last_restaurant"] = name
        return state, f"已点{name}（Mock，未真实下单）"
    if tool == "get_movies":
        return state, "今日影片已列出（Mock，3 部）"
    if tool == "select_seat":
        seat = params.get("seat", "A1")
        state["seat"] = seat
        return state, f"已选座位 {seat}（Mock）"
    if tool == "get_route":
        _dest = params.get("destination", "合肥南站")
        _d, _eta = NAV_DESTINATIONS.get(_dest, (12, 25))
        return state, f"{_dest}路线：{_d} 公里，约 {_eta} 分钟（Mock，未开始导航）"
    if tool == "find_charging":
        return state, "附近充电站已列出（Mock，3 个）"
    return state, f"未知工具 {tool}，未执行"


def apply_action(state, tool, params):
    """公开入口：执行动作后记一个功率历史点（供能耗页画真实操作曲线）。"""
    state, result = _apply_action(state, tool, params)
    _record_power(state, tool)
    return state, result


def highest_power_device(state):
    """返回当前开启设备中功率最高的那个 (设备名, 功率)，没有则返回 (None, 0.0)。
    供“把耗电最大的那个关掉”这类状态指代用，llm_adapter 里已有内联实现，这里只是统一出口。"""
    candidates = [
        ("ac", state["ac_power_kw"] if state["ac_on"] else 0.0),
        ("seat_heating", state["seat_heating_power_kw"] if state["seat_heating_on"] else 0.0),
        ("steering_heating", state["steering_heating_power_kw"] if state["steering_heating_on"] else 0.0),
        ("purifier", state["purifier_power_kw"] if state["purifier_on"] else 0.0),
    ]
    candidates.sort(key=lambda x: x[1], reverse=True)
    if candidates[0][1] > 0:
        return candidates[0]
    return None, 0.0


def range_if_only(power_kw):
    """假设只开某功率的负载，算续航（用于解释对比，不改状态）。"""
    cons = BASE_CONSUMPTION_KWH_PER_100KM + power_kw * (100.0 / AVG_SPEED_KMH)
    return int(round(37.2 / cons * 100)), round(cons, 2)


def range_at_power(state, power_kw):
    """按当前剩余电量算只开某功率负载时的续航：续航 = 剩余电量 ÷ (13.4 + 功率×100/45) × 100。
    与 _recalc / range_if_only 同一公式，区别只在用 state 的真实剩余电量（低电量时不写死 37.2）。"""
    cons = BASE_CONSUMPTION_KWH_PER_100KM + power_kw * (100.0 / AVG_SPEED_KMH)
    return int(round(state["battery_kwh_remaining"] / cons * 100)), round(cons, 2)


# 行程预规划三套方案（第 4.8 步新颖点：出发前算好账，用户只选不用算）。
# 功率全部由 POWER 表里的固定值拼出来，不编新数字：
#   舒适 = 空调制热 1.20 + 净化 0.06 = 1.26 kW；省电 = 座椅 0.08 + 方向盘 0.05 + 空调低风 0.15 = 0.28 kW；
#   健康 = 空调低风 0.15 + 座椅 0.08 + 方向盘 0.05 + 净化 0.06 = 0.34 kW。
# 执行时按同一套工具组合落地（见 llm_adapter 选方案执行），计划功率与执行功率对得上。
TRIP_PLAN_DEFS = [
    {"key": "comfort", "name": "舒适方案", "power_kw": 1.26, "air": "净化开＋外循环新风", "comfort": "高（整车升温快）"},
    {"key": "eco", "name": "省电方案", "power_kw": 0.28, "air": "外循环新风，净化不开", "comfort": "较高（体感暖、整车升温慢）"},
    {"key": "health", "name": "健康方案", "power_kw": 0.34, "air": "净化开＋内循环", "comfort": "较高（保暖加防花粉）"},
]


def trip_plans(state, dest, allergy=False):
    """行程预规划：按目的地距离/时长、当前剩余电量，算三套方案的到站剩余续航。
    到站剩余续航 = 该方案功率下的续航 − 目的地距离（同功率跑完全程，剩余电量只够再跑这么远）。
    过敏时舒适方案的空气处理也改成内循环（文案与执行一致）。不改 state。"""
    # 第 5.1 步问题 2（P0）：未知目的地不套用合肥南站的 12 km，返回空列表，调用方先反问。
    if dest not in NAV_DESTINATIONS:
        return []
    dist, eta = NAV_DESTINATIONS[dest]
    out = []
    for d in TRIP_PLAN_DEFS:
        r, cons = range_at_power(state, d["power_kw"])
        air = d["air"]
        if allergy and d["key"] == "comfort":
            air = "净化开＋内循环"
        out.append({
            "key": d["key"], "name": d["name"], "power_kw": d["power_kw"],
            "consumption_kwh_per_100km": cons, "range_km": r,
            "arrival_range_km": max(0, r - dist),
            "distance_km": dist, "eta_min": eta,
            "energy_kwh": round(dist * cons / 100, 2),
            "air": air, "comfort": d["comfort"],
        })
    return out

def plan_table():
    """域扩展经济性：三种取暖方案的可对比表，数字全部由上式算出，不改状态。
    方案：A 纯空调制热 1.20kW；B 省电方案 0.28kW；C 仅座椅+方向盘加热 0.13kW。"""
    plans = []
    for name, power, comfort in [
        ("A 纯空调制热", POWER["ac_heating"], "高（整车升温快）"),
        ("B 省电方案（座椅+方向盘+空调低风）", 0.28, "较高（体感暖、整车升温慢）"),
        ("C 仅座椅+方向盘加热", 0.13, "中（只暖身体和手）"),
    ]:
        r, cons = range_if_only(power)
        plans.append({
            "name": name, "power_kw": power,
            "consumption_kwh_per_100km": cons, "range_km": r, "comfort": comfort,
        })
    return plans

def energy_chart_data():
    """能耗页折线图数据：同一公式算出的“功率 -> 续航”点，不是实测曲线。
    点：0 / 0.13 / 0.28 / 0.60 / 1.20 kW，续航由 range_if_only 算出。"""
    return [{"power_kw": p, "range_km": range_if_only(p)[0]}
            for p in (0.0, 0.13, 0.28, 0.60, 1.20)]


def air_chart_data(state):
    """空气页对比数据：全部取自当前 Mock 状态的真实值，不编造历史。
    车外 / 车内当前 / 健康目标（PM2.5 35）。"""
    return [
        {"label": "车外 PM2.5", "value": state["pm25_outside"]},
        {"label": "车内 PM2.5", "value": state["pm25_inside"]},
        {"label": "健康目标", "value": 35},
    ]


def state_summary(state):
    return {
        "soc_percent": state["soc_percent"],
        "range_km": state["range_km"],
        "temp_inside_c": state["temp_inside_c"],
        "temp_outside_c": state["temp_outside_c"],
        "temp_target_c": state["temp_target_c"],
        "ac_on": state["ac_on"],
        "ac_mode": state["ac_mode"],
        "ac_power_kw": state["ac_power_kw"],
        "seat_heating_on": state["seat_heating_on"],
        "seat_heating_power_kw": state["seat_heating_power_kw"],
        "seat_heat": dict(state["seat_heat"]),
        "steering_heating_on": state["steering_heating_on"],
        "purifier_on": state["purifier_on"],
        "ventilation": state["ventilation"],
        "window_open": state["window_open"],
        "windows": dict(state["windows"]),
        "lights_on": state["lights_on"],
        "front_lights_on": state["front_lights_on"],
        "rear_lights_on": state["rear_lights_on"],
        "volume_level": state["volume_level"],
        "music_playing": state["music_playing"],
        "mode": state["mode"],
        "pm25_inside": state["pm25_inside"],
        "pm25_outside": state["pm25_outside"],
        "co2_ppm": state["co2_ppm"],
        "voc_mg_m3": state["voc_mg_m3"],
        "pollen_level": state["pollen_level"],
        "air_quality_inside": state["air_quality_inside"],
        "music": state["music"],
        "music_track": state["music_track"],
        "music_track_index": state["music_track_index"],
        "playlist": PLAYLIST,
        "navigation": state["navigation"],
        "nav_destination": state["nav_destination"],
        "nav_distance_km": state["nav_distance_km"],
        "nav_eta_min": state["nav_eta_min"],
        "nav_route": state["nav_route"],
        "nav_destinations": [{"name": k, "distance_km": v[0], "eta_min": v[1]}
                             for k, v in NAV_DESTINATIONS.items()
                             if k in ("合肥南站", "合肥新桥机场", "大众智能电动汽车中心", "合肥大学", "充电站")],
        "energy_chart": energy_chart_data(),
        "power_history": list(POWER_HISTORY),
        "planned_power_kw": PLANNED["power_kw"],
        "planned_label": PLANNED["label"],
        "air_chart": air_chart_data(state),
        "plan_table": plan_table(),
        "phone": state["phone"],
        "weather": state.get("weather", WEATHER["合肥"]),
        "restaurants": RESTAURANTS,
        "movies": MOVIES,
        "charging_stations": CHARGING_STATIONS,
        "last_restaurant": state.get("last_restaurant", ""),
        "movie": state.get("movie", ""),
        "seat": state.get("seat", ""),
        "charging": state.get("charging", ""),
        "domains": DOMAINS,
        "total_extra_power_kw": state["total_extra_power_kw"],
        "consumption_kwh_per_100km": state["consumption_kwh_per_100km"],
        "tool_count": len(TOOL_REGISTRY),
    }
