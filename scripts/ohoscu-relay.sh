#!/bin/sh
# ohoscu-relay.sh —— dsh-computer-use-ohos 的特权执行腿。
#
# 为什么需要它：DSHM 应用沙箱里 execve /system/bin/uitest 会被 SELinux 拒（EACCES），
# hdc 的 server 也拿不到 UDS。系统终端（HiShell）的域才有这两条腿。
#
# 用法（在 HiShell 里）：
#   sh ohoscu-relay.sh                       # 常驻，自动找无线调试端口
#   sh ohoscu-relay.sh --queue /xxx/.ohoscu  # 指定队列目录（要和插件一致）
#   sh ohoscu-relay.sh --once                # 只处理一轮就退出（调试用）
#   sh ohoscu-relay.sh --port 33581          # 指定 hdc 端口
#   sh ohoscu-relay.sh --mode direct|hdc     # 强制执行腿（默认自动）
#
# 协议：队列目录下
#   req/<id>.json   {"id","op","args"}        插件写，本脚本消费后删除
#   res/<id>.json   {"id","ok","code","exit","ms","files":{...}}   本脚本写
#   files/<id>.*    命令输出 / 布局树 / 截图等大块产物
#   relay.json      心跳 {"pid","at","hdc","port","mode","target"}
#
# 注意：res 里只放 ASCII 机读字段；stdout/stderr 一律落 files/，免得在 sh 里做 JSON 转义。

set -u

QUEUE_DEFAULT="/storage/Users/currentUser/DSHM/.ohoscu"
QUEUE="$QUEUE_DEFAULT"
PORT=""
MODE="auto"
ONCE=0
TCP_MODE=0
TCP_PORT=8901
TMP="${OHOSCU_TMP:-/data/local/tmp}"
HDC="${OHOSCU_HDC:-}"

while [ $# -gt 0 ]; do
  case "$1" in
    --queue) QUEUE="$2"; shift 2;;
    --port) PORT="$2"; shift 2;;
    --mode) MODE="$2"; shift 2;;
    --once) ONCE=1; shift;;
    --tcp) TCP_MODE=1; shift;;
    --tcp-port) TCP_PORT="$2"; shift 2;;
    -h|--help) sed -n '2,20p' "$0"; exit 0;;
    *) echo "未知参数: $1"; exit 2;;
  esac
done

# 脚本自身路径与修改时间：用于“脚本更新后自动重启”，省掉每次改完都要回 HiShell 手动重启
case "$0" in
  /*) SCRIPT_PATH="$0";;
  *) SCRIPT_PATH="$(pwd)/$0";;
esac
SCRIPT_MTIME=$(stat -c %Y "$SCRIPT_PATH" 2>/dev/null || echo 0)
SELF_MTIME_CHECK=0

REQ="$QUEUE/req"; RES="$QUEUE/res"; FILES="$QUEUE/files"
mkdir -p "$REQ" "$RES" "$FILES" 2>/dev/null || {
  echo "✗ 建不了队列目录 $QUEUE（换个 --queue，插件那边也要一致）"; exit 1; }

log() { echo "[$(date +%H:%M:%S)] $*" >&2; }

heartbeat() {
  HB_MODE="${1:-$MODE_RESOLVED}"
  HB_NOW=$(date +%s)
  HB_AT="${HB_NOW}000"
  printf '{"pid":%s,"at":%s,"hdc":"%s","port":"%s","mode":"%s","target":"%s","queue":"%s"}\n' \
    "$$" "$HB_AT" "$HDC" "$PORT" "$HB_MODE" "${DEV_TARGET:-}" "$QUEUE" > "$QUEUE/relay.json.tmp"
  mv -f "$QUEUE/relay.json.tmp" "$QUEUE/relay.json"
}

# ── hdc 定位 ───────────────────────────────────────────────────────────────
if [ -z "$HDC" ]; then
  if command -v hdc >/dev/null 2>&1; then
    HDC=$(command -v hdc)
  elif [ -x /data/service/hnp/hmos-clt.org/hmos-clt_1.0.0/sdk/default/openharmony/toolchains/hdc ]; then
    HDC=/data/service/hnp/hmos-clt.org/hmos-clt_1.0.0/sdk/default/openharmony/toolchains/hdc
  fi
fi
[ -n "$HDC" ] && [ -x "$HDC" ] || HDC=""

# ── 端口发现：/proc/net/tcp 里 127.0.0.1 的 LISTEN ────────────────────────
hex2dec() { printf '%d' "0x$1" 2>/dev/null || echo 0; }
discover_port() {
  [ -r /proc/net/tcp ] || return 1
  # 字段：sl local_address rem_address st ...；state 0A = LISTEN
  awk 'NR>1 && $4=="0A" { split($2, a, ":"); ip=a[1]; port=a[2];
      if (ip=="0100007F") print port }' /proc/net/tcp 2>/dev/null | while read -r hp; do
    p=$(hex2dec "$hp")
    # 无线调试端口通常在高位随机段
    if [ "$p" -ge 1024 ]; then echo "$p"; fi
  done | sort -u
}

try_connect() { # $1 = port
  [ -n "$HDC" ] || return 1
  "$HDC" tconn "127.0.0.1:$1" >/dev/null 2>&1
  T=$("$HDC" list targets 2>/dev/null | head -1)
  case "$T" in
    ""|*Unauthorized*|*Empty*) return 1;;
    *) echo "$T"; return 0;;
  esac
}

connect_device() {
  [ -n "$HDC" ] || { log "⚠ 没有 hdc，只能走 direct 腿"; return 1; }
  CANDIDATES="$PORT"
  if [ -z "$CANDIDATES" ]; then
    CANDIDATES=$(discover_port | tr '\n' ' ')
    CANDIDATES="$CANDIDATES 33581"
  fi
  for p in $CANDIDATES; do
    DEV_TARGET=$(try_connect "$p")
    if [ -n "$DEV_TARGET" ]; then
      PORT="$p"
      log "✓ 连上设备：$DEV_TARGET（端口 $p）"
      return 0
    fi
  done
  log "⚠ 没有可连的 hdc 目标（无线调试关着？端口变了？）"
  return 1
}

# ── 执行腿 ─────────────────────────────────────────────────────────────────
direct_ok() {
  [ -x /system/bin/uitest ] || return 1
  rm -f "$TMP/ohoscu-probe.json" 2>/dev/null
  /system/bin/uitest dumpLayout -p "$TMP/ohoscu-probe.json" >/dev/null 2>&1
  [ -s "$TMP/ohoscu-probe.json" ]
}

# 执行腿：探测不阻塞。启动只按配置定“用哪条腿”，真正连设备推迟到第一个请求（懒连接），
# 这样中继一启动就能亮心跳，不会卡在 hdc 连接上。
MODE_RESOLVED=""
case "$MODE" in
  direct) MODE_RESOLVED="direct";;
  hdc) MODE_RESOLVED="hdc";;
  *)
    if [ -n "$HDC" ]; then MODE_RESOLVED="hdc"; else MODE_RESOLVED="none"; fi
    ;;
esac

log "队列：$QUEUE"
log "配置腿：$MODE_RESOLVED${HDC:+  hdc=$HDC}"
[ "$MODE_RESOLVED" = "direct" ] && direct_ok && log " direct 腿可用" || true

DEV_READY=0
DEV_FAILED_AT=0
ensure_device() {
  [ "$DEV_READY" -eq 1 ] && return 0
  # 连不上就退避 10 秒，别让每条请求都在 hdc 上耗十几秒
  NOWD=$(date +%s)
  [ "$DEV_FAILED_AT" -gt 0 ] && [ $(( NOWD - DEV_FAILED_AT )) -lt 10 ] && return 1
  if connect_device >/dev/null 2>&1; then
    DEV_READY=1
    DEV_FAILED_AT=0
    heartbeat
    return 0
  fi
  DEV_FAILED_AT=$NOWD
  heartbeat
  return 1
}

# 目标设备（多设备协同）：请求里带 target 时所有 hdc 调用加 -t
REQ_TARGET=""
hc() { # hc shell "cmd" / hc file recv a b
  if [ -n "$REQ_TARGET" ]; then "$HDC" -t "$REQ_TARGET" "$@"; else "$HDC" "$@"; fi
}

# 远端/本地执行：把命令串交给当前腿
remote() { # $1 = 命令串；stderr 合并进 stdout
  if [ "$MODE_RESOLVED" = "direct" ]; then
    sh -c "$1" 2>&1
  elif [ "$MODE_RESOLVED" = "hdc" ]; then
    if ensure_device; then
      hc shell "$1" 2>&1
    else
      echo "no-hdc-target：连不上本机调试口（无线调试关着 / 端口变了 / 未授权）"
      return 127
    fi
  else
    echo "no-execution-leg：本机既没有 hdc 也没有 uitest，换个 --queue/环境再试"
    return 127
  fi
}

# 把一个远端文件搬到队列 files/ 下
fetch() { # $1 = 远端路径  $2 = 本地目标
  if [ "$MODE_RESOLVED" = "direct" ]; then
    cp -f "$1" "$2" 2>/dev/null || return 1
  else
    ensure_device || return 1
    hc file recv "$1" "$2" >/dev/null 2>&1 || return 1
  fi
  [ -s "$2" ]
}

# ── 单个请求处理 ───────────────────────────────────────────────────────────
json_str() { # 从 req JSON 里抠字符串字段：json_str <file> <key>
  sed -n 's/.*"'"$2"'"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$1" | head -1
}
json_num() {
  sed -n 's/.*"'"$2"'"[[:space:]]*:[[:space:]]*\(-\{0,1\}[0-9][0-9]*\).*/\1/p' "$1" | head -1
}

# 单引号安全化：文本里带 ' 也不会把命令拆散
shq() { printf '%s' "$1" | sed "s/'/'\\\\''/g"; }

write_res() { # $1=id $2=ok(1/0) $3=code $4=exit $5=ms $6=files-json-fragment
  TMPR="$RES/$1.json.tmp"
  if [ "$2" -eq 1 ]; then JB=true; else JB=false; fi
  printf '{"id":"%s","ok":%s,"code":"%s","exit":%s,"ms":%s,"files":{%s}}\n' \
    "$1" "$JB" "$3" "${4:-null}" "${5:-0}" "${6:-}" > "$TMPR"
  mv -f "$TMPR" "$RES/$1.json"
}

run_request() { # $1 = req 文件
  F="$1"
  ID=$(json_str "$F" id)
  OP=$(json_str "$F" op)
  [ -n "$ID" ] && [ -n "$OP" ] || { rm -f "$F"; return; }
  log "← $OP ${ID}"
  START=$(date +%s)
  REQ_TARGET=$(json_str "$F" target)
  OUT="$FILES/$ID.out"; ERR="$FILES/$ID.err"
  FILES_JSON="\"out\":\"$OUT\",\"err\":\"$ERR\""
  CODE="ok"; OK=1

  # 一步普通命令：输出进 files，退出码非 0 判失败
  step() {
    remote "$1" > "$OUT" 2> "$ERR"
    RC=$?
    if [ "$RC" -ne 0 ]; then OK=0; CODE="exec-failed"; fi
    return 0
  }

  # 中继本机（不走 hdc shell）执行的命令，比如 hdc 自身的管理命令
  step_local() {
    sh -c "$1" > "$OUT" 2> "$ERR"
    RC=$?
    if [ "$RC" -ne 0 ]; then OK=0; CODE="exec-failed"; fi
    return 0
  }

  case "$OP" in
    probe-local)
      # 在**中继进程自身**的域里跑一段固定脚本（队列目录里的 probe-local.sh），
      # 结果写 probe-local.log。不走 json_str，避免命令里的引号被 shell 解析坏掉。
      if [ -f "$QUEUE/probe-local.sh" ]; then
        # 探针必须有超时兜底：中继是单线程，任何阻塞命令都会让它整体卡住（有过一次）
        if command -v timeout >/dev/null 2>&1; then
          timeout 12 sh "$QUEUE/probe-local.sh" > "$QUEUE/probe-local.log" 2>&1
        else
          sh "$QUEUE/probe-local.sh" > "$QUEUE/probe-local.log" 2>&1
        fi
        step "echo probe-ran"
      else
        step "echo no-probe-script"
      fi
      ;;
    tcp-up)
      # 由中继自己拉起 TCP worker：它和本进程同域，能看见仓库里的脚本
      TCPW_PORT=$(json_str "$F" port)
      [ -n "$TCPW_PORT" ] || TCPW_PORT="$TCP_PORT"
      nohup sh "$SCRIPT_PATH" --queue "$QUEUE" --tcp --tcp-port "$TCPW_PORT" >> "$QUEUE/relay.log" 2>&1 &
      step "echo spawned-tcp-worker port=$TCPW_PORT pid=$!"
      ;;
    tcp-down)
      step "kill \$(pgrep -f 'ohoscu-relay.sh --tcp' 2>/dev/null) 2>/dev/null; echo tcp-down"
      ;;
    ping)
      step "echo relay-ok"
      ;;
    tree)
      REMOTE_JSON="$TMP/ohoscu-$ID.json"
      W_BUNDLE=$(json_str "$F" window)
      W_WID=$(json_str "$F" windowId)
      W_DISP=$(json_str "$F" display)
      DOPTS=""
      [ -n "$W_BUNDLE" ] && DOPTS="$DOPTS -b $W_BUNDLE"
      [ -n "$W_WID" ] && DOPTS="$DOPTS -w $W_WID"
      [ -n "$W_DISP" ] && DOPTS="$DOPTS -d $W_DISP"
      step "rm -f $REMOTE_JSON; uitest dumpLayout -p $REMOTE_JSON $DOPTS; ls -l $REMOTE_JSON 2>/dev/null"
      LOCAL_JSON="$FILES/$ID.json"
      if [ "$OK" -eq 1 ] && fetch "$REMOTE_JSON" "$LOCAL_JSON"; then
        FILES_JSON="$FILES_JSON,\"layout\":\"$LOCAL_JSON\""
      else
        OK=0; [ "$CODE" = "ok" ] && CODE="tree-fetch-failed"
      fi
      ;;
    targets)
      if [ -n "$HDC" ]; then step_local "\"$HDC\" list targets"; else OK=0; CODE="no-hdc"; echo "no-hdc" > "$OUT"; fi
      ;;
    tconn)
      KEY=$(json_str "$F" key); RM=$(json_str "$F" remove)
      case "$KEY" in
        ""|*[!A-Za-z0-9._:-]*) OK=0; CODE="bad-key"; echo "target key 不合法" > "$OUT";;
        *)
          if [ "$RM" = "1" ] || [ "$RM" = "true" ]; then
            step_local "\"$HDC\" tconn \"$KEY\" -remove"
          else
            step_local "\"$HDC\" tconn \"$KEY\""
          fi
          ;;
      esac
      ;;
    uiInputRaw)
      RAW=$(json_str "$F" args)
      step "uitest uiInput $RAW"
      ;;
    caps)
      {
        echo '### uitest-help'
        remote "uitest --help 2>&1 | head -60"
        echo '### uitest-uiinput-help'
        remote "uitest uiInput 2>&1 | head -40"
        echo '### snapshot-help'
        remote "snapshot_display -h 2>&1 | head -40"
        echo '### uinput-help'
        remote "uinput --help 2>&1 | head -40"
        echo '### binaries'
        remote "ls /system/bin 2>/dev/null | tr '\n' ' '"
        echo '### hidumper-services'
        remote "hidumper -ls 2>&1 | head -120"
        echo '### hdc-targets'
        if [ -n "$HDC" ]; then "$HDC" list targets 2>&1; fi
        echo '### end'
      } > "$OUT" 2> "$ERR"
      ;;
    shot)
      REMOTE_IMG="$TMP/ohoscu-$ID.jpeg"
      DISP=$(json_str "$F" display)
      if [ -n "$DISP" ]; then
        step "rm -f $REMOTE_IMG; snapshot_display -f $REMOTE_IMG -i $DISP; ls -l $REMOTE_IMG 2>/dev/null"
      else
        step "rm -f $REMOTE_IMG; snapshot_display -f $REMOTE_IMG; ls -l $REMOTE_IMG 2>/dev/null"
      fi
      LOCAL_IMG="$FILES/$ID.jpeg"
      if [ "$OK" -eq 1 ] && fetch "$REMOTE_IMG" "$LOCAL_IMG"; then
        FILES_JSON="$FILES_JSON,\"image\":\"$LOCAL_IMG\""
      else
        OK=0; [ "$CODE" = "ok" ] && CODE="shot-fetch-failed"
      fi
      ;;
    click|dblclick|longclick)
      X=$(json_num "$F" x); Y=$(json_num "$F" y)
      case "$OP" in
        click) SUB=click;; dblclick) SUB=doubleClick;; longclick) SUB=longClick;;
      esac
      step "uitest uiInput $SUB $X $Y"
      ;;
    swipe)
      X1=$(json_num "$F" x1); Y1=$(json_num "$F" y1); X2=$(json_num "$F" x2); Y2=$(json_num "$F" y2)
      V=$(json_num "$F" velocity); [ -n "$V" ] || V=600
      M=$(json_str "$F" mode); [ -n "$M" ] || M=drag
      DISP=$(json_str "$F" display)
      if [ -n "$DISP" ]; then
        step "uitest uiInput $M $X1 $Y1 $X2 $Y2 $V $DISP"
      else
        step "uitest uiInput $M $X1 $Y1 $X2 $Y2 $V"
      fi
      ;;
    dircFling)
      D=$(json_num "$F" direction); V=$(json_num "$F" velocity); S=$(json_num "$F" step)
      [ -n "$V" ] || V=2000
      if [ -n "$S" ] && [ "$S" != "0" ]; then
        step "uitest uiInput dircFling $D $V $S"
      else
        step "uitest uiInput dircFling $D $V"
      fi
      ;;
    key)
      K=$(json_str "$F" name)
      DISP=$(json_str "$F" display)
      if [ -n "$DISP" ]; then
        step "uitest uiInput keyEvent $K $DISP"
      else
        step "uitest uiInput keyEvent $K"
      fi
      ;;

    # 组合键：uitest 原生支持 keyEvent <id0> <id1> [id2] [displayId]
    keys)
      ID0=$(json_num "$F" id0); ID1=$(json_num "$F" id1); ID2=$(json_num "$F" id2)
      DISP=$(json_str "$F" display)
      if [ -n "$ID2" ] && [ "$ID2" != "0" ]; then
        ARGS="$ID0 $ID1 $ID2"
      elif [ -n "$ID1" ] && [ "$ID1" != "0" ]; then
        ARGS="$ID0 $ID1"
      else
        ARGS="$ID0"
      fi
      [ -n "$DISP" ] && ARGS="$ARGS $DISP"
      step "uitest uiInput keyEvent $ARGS"
      ;;

    # 鼠标滚轮：uinput -M -s <delta>（正值向后、负值向前），比拖拽更接近 PC 语义
    scroll)
      DELTA=$(json_num "$F" delta); TIMES=$(json_num "$F" times); DISP=$(json_str "$F" display)
      [ -n "$TIMES" ] && [ "$TIMES" -gt 0 ] || TIMES=1
      [ "$TIMES" -gt 20 ] && TIMES=20
      PREFIX=""
      [ -n "$DISP" ] && PREFIX="-D $DISP"
      I=0; CMD=""
      while [ "$I" -lt "$TIMES" ]; do
        CMD="$CMD uinput $PREFIX -M -s $DELTA;"
        I=$((I + 1))
      done
      step "$CMD"
      ;;
    text)
      X=$(json_num "$F" x); Y=$(json_num "$F" y)
      TXT=$(json_str "$F" text)
      Q=$(shq "$TXT")
      DISP=$(json_str "$F" display)
      if [ -z "$X" ] || [ -z "$Y" ]; then
        if [ -n "$DISP" ]; then
          step "uitest uiInput text '$Q' $DISP"
        else
          step "uitest uiInput text '$Q'"
        fi
      elif [ -n "$DISP" ]; then
        step "uitest uiInput inputText $X $Y '$Q' $DISP"
      else
        step "uitest uiInput inputText $X $Y '$Q'"
      fi
      ;;
    app)
      A=$(json_str "$F" action); B=$(json_str "$F" bundleName); AB=$(json_str "$F" abilityName)
      case "$A" in
        list) step "aa dump -l";;
        start) [ -n "$AB" ] || AB=EntryAbility; step "aa start -a $AB -b $B";;
        stop) step "aa force-stop $B";;
        *) OK=0; CODE="bad-action";;
      esac
      ;;
    shell)
      CMD=$(json_str "$F" command)
      step "$CMD"
      ;;
    *)
      OK=0; CODE="unknown-op"
      ;;
  esac

  # 命令没跑起来 / 明确报错时，别把 ok 写成 true 让上层误判
  if [ -s "$OUT" ] && grep -qiE 'no-hdc-target|no-execution-leg|no-execution' "$OUT" 2>/dev/null; then
    OK=0; [ "$CODE" = "ok" ] && CODE="no-execution-leg"
  fi
  if [ -s "$ERR" ] && grep -qiE 'error:|failed|denied|invalid|不存在' "$ERR" 2>/dev/null; then
    OK=0; [ "$CODE" = "ok" ] && CODE="command-failed"
  fi

  NOW=$(date +%s)
  MS=$(( (NOW - START) * 1000 ))
  write_res "$ID" "$OK" "$CODE" "0" "$MS" "$FILES_JSON"
  # 运行日志留在队列里：插件用 ohoscu_relay {action:"log"} 就能看，不必切回 HiShell
  {
    printf '%s %s %s ok=%s code=%s exit=%s\n' "$(date +%H:%M:%S)" "$OP" "$ID" "$OK" "$CODE" "0"
  } >> "$QUEUE/relay.log" 2>/dev/null
  if [ -f "$QUEUE/relay.log" ] && [ "$(wc -l < "$QUEUE/relay.log" 2>/dev/null || echo 0)" -gt 400 ]; then
    tail -200 "$QUEUE/relay.log" > "$QUEUE/relay.log.tmp" 2>/dev/null && mv -f "$QUEUE/relay.log.tmp" "$QUEUE/relay.log"
  fi
  rm -f "$F"
}

cleanup() { log "收到退出信号，摘掉心跳"; rm -f "$QUEUE/relay.json"; exit 0; }
# Ctrl-C 仍然立即退出；SIGHUP（终端挂断）忽略——不带停中继；TERM 记一笔再退出
trap cleanup INT TERM
trap 'log "收到 SIGHUP（终端挂断），继续运行"' HUP

heartbeat
printf '%s relay-start mode=%s hdc=%s pid=%s\n' "$(date +%H:%M:%S)" "$MODE_RESOLVED" "$HDC" "$$" >> "$QUEUE/relay.log" 2>/dev/null
log "开始轮询（Ctrl-C 退出）"


# ── TCP 模式：反向连接（插件侧监听，我们连进去取活）────────────────────────
# 协议见 lib/tcp.mjs 顶部注释：GET 取一条 → 执行 → RES <id> + 一行 JSON 回填。
if [ "$TCP_MODE" -eq 1 ]; then
  log "TCP 模式：连接 127.0.0.1:$TCP_PORT 取活"
  printf '%s relay-start mode=tcp port=%s pid=%s\n' "$(date +%H:%M:%S)" "$TCP_PORT" "$$" >> "$QUEUE/relay.log" 2>/dev/null
  while :; do
    LINE=$(printf 'GET\n' | /bin/netcat 127.0.0.1 "$TCP_PORT" 2>/dev/null | head -1)
    if [ -z "$LINE" ]; then
      # 插件侧还没监听/刚重启：轻量重试
      sleep 1
      continue
    fi
    case "$LINE" in
      -) sleep 0.08 2>/dev/null || sleep 1; continue;;
    esac
    REQ_ID=${LINE%%	*}
    REQ_JSON=${LINE#*	}
    if [ -z "$REQ_ID" ] || [ "$REQ_ID" = "$REQ_JSON" ]; then sleep 0.2; continue; fi
    F="$REQ/$REQ_ID.json"
    PREV_IFS=$IFS; IFS=; printf '%s' "$REQ_JSON" > "$F"; IFS=$PREV_IFS
    run_request "$F"
    if [ -f "$RES/$REQ_ID.json" ]; then
      { printf 'RES %s\n' "$REQ_ID"; cat "$RES/$REQ_ID.json"; printf '\n'; } | /bin/netcat 127.0.0.1 "$TCP_PORT" 2>/dev/null
    else
      { printf 'RES %s\n' "$REQ_ID"; printf '{"ok":false,"code":"no-result","error":"中继没产出结果"}\n'; } | /bin/netcat 127.0.0.1 "$TCP_PORT" 2>/dev/null
    fi
  done
fi

while :; do
  heartbeat
  # 每 50 轮（约 10 秒）看一次脚本有没有被改过：改过就带着原参数 exec 自己
  SELF_MTIME_CHECK=$((SELF_MTIME_CHECK + 1))
  if [ "$SELF_MTIME_CHECK" -ge 50 ]; then
    SELF_MTIME_CHECK=0
    NEW_MTIME=$(stat -c %Y "$SCRIPT_PATH" 2>/dev/null || echo "$SCRIPT_MTIME")
    if [ "$NEW_MTIME" != "$SCRIPT_MTIME" ]; then
      log "↻ 检测到中继脚本已更新（mtime $SCRIPT_MTIME → $NEW_MTIME），重启自身"
      printf '%s relay-reload from_mtime=%s to_mtime=%s\n' "$(date +%H:%M:%S)" "$SCRIPT_MTIME" "$NEW_MTIME" >> "$QUEUE/relay.log" 2>/dev/null
      # 用原参数重启（不要塞空字符串参数，否则会被当成未知参数）
      RELOAD_ARGS="--queue $QUEUE --mode $MODE"
      [ -n "$PORT" ] && RELOAD_ARGS="$RELOAD_ARGS --port $PORT"
      [ "$ONCE" -eq 1 ] && RELOAD_ARGS="$RELOAD_ARGS --once"
      exec sh "$SCRIPT_PATH" $RELOAD_ARGS
    fi
  fi
  for F in "$REQ"/*.json; do
    [ -f "$F" ] || continue
    case "$F" in *.tmp) continue;; esac
    run_request "$F"
  done
  if [ "$ONCE" -eq 1 ]; then log "--once：本轮结束"; exit 0; fi
  sleep 0.05 2>/dev/null || sleep 0.2 2>/dev/null || sleep 1
done
