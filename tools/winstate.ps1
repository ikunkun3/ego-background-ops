# winstate.ps1 - inspect / move the ego agent Chrome window without touching other apps.
# Window ownership is resolved from ego-lite's browser.json pid, so a user's own
# Chrome windows are never touched.
#
#   -Action report     : list agent windows + foreground + verdict (default)
#   -Action minimize   : minimize every agent window (SW_MINIMIZE)
#   -Action restore    : un-minimize agent windows without raising them (SW_SHOWNOACTIVATE)
#   -Action list       : list every visible top-level window with pid/class/title
#   -TargetPid <n>     : override the pid read from browser.json
param(
  [ValidateSet('report','minimize','restore','list')]
  [string]$Action = 'report',
  [int]$TargetPid = 0
)

Add-Type -Namespace Win -Name Api -MemberDefinition @'
[DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
[DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);
[DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int n);
[DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
[DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
[DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetWindowTextW(IntPtr h, System.Text.StringBuilder s, int n);
[DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetClassNameW(IntPtr h, System.Text.StringBuilder s, int n);
public delegate bool EnumProc(IntPtr h, IntPtr p);
[DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr p);
'@

function Get-TopWindows {
  $list = New-Object System.Collections.ArrayList
  $cb = [Win.Api+EnumProc]{
    param($h, $unused)
    if ([Win.Api]::IsWindowVisible($h)) {
      $sb = New-Object System.Text.StringBuilder 512
      [void][Win.Api]::GetWindowTextW($h, $sb, 512)
      $cls = New-Object System.Text.StringBuilder 256
      [void][Win.Api]::GetClassNameW($h, $cls, 256)
      $wpid = 0
      [void][Win.Api]::GetWindowThreadProcessId($h, [ref]$wpid)
      [void]$list.Add([pscustomobject]@{
        Hwnd = $h; ProcId = [int]$wpid; Title = $sb.ToString(); Class = $cls.ToString()
        Minimized = [Win.Api]::IsIconic($h)
      })
    }
    return $true
  }
  [void][Win.Api]::EnumWindows($cb, [IntPtr]::Zero)
  return $list
}

function Get-AgentPid {
  if ($TargetPid -gt 0) { return $TargetPid }
  $bj = Join-Path $env:LOCALAPPDATA 'ego-lite-linux\browser.json'
  if (Test-Path $bj) {
    try {
      $j = Get-Content $bj -Raw | ConvertFrom-Json
      if ($j.pid) { return [int]$j.pid }
    } catch {}
  }
  return 0
}

$agentPid = Get-AgentPid
$all = Get-TopWindows

if ($Action -eq 'list') {
  $all | Sort-Object ProcId | ForEach-Object {
    "{0,8} pid={1,-6} min={2,-5} class={3} title={4}" -f $_.Hwnd, $_.ProcId, $_.Minimized, $_.Class, $_.Title
  }
  return
}

if ($agentPid -le 0) { "AGENT_PID_UNKNOWN"; return }

# Chrome's real browser windows are class "Chrome_WidgetWin_1"; skip helper windows.
$agentWins = @($all | Where-Object { $_.ProcId -eq $agentPid -and $_.Class -eq 'Chrome_WidgetWin_1' -and $_.Title -ne '' })

if ($Action -eq 'minimize') {
  $n = 0
  foreach ($w in $agentWins) {
    if (-not $w.Minimized) { [void][Win.Api]::ShowWindow($w.Hwnd, 6); $n++ }
  }
  "MINIMIZED=$n"
  return
}

if ($Action -eq 'restore') {
  $n = 0
  foreach ($w in $agentWins) {
    if ($w.Minimized) { [void][Win.Api]::ShowWindow($w.Hwnd, 4); $n++ }
  }
  "RESTORED=$n"
  return
}

$fgHwnd = [Win.Api]::GetForegroundWindow()
$fg = $all | Where-Object { $_.Hwnd -eq $fgHwnd } | Select-Object -First 1

"AGENT_PID=$agentPid"
"AGENT_WINDOWS=$($agentWins.Count)"
foreach ($w in $agentWins) {
  "AGENT_WINDOW hwnd=$($w.Hwnd) minimized=$($w.Minimized) title=$($w.Title)"
}
if ($fg) {
  $isAgent = [bool]($agentWins | Where-Object { $_.Hwnd -eq $fg.Hwnd })
  "FOREGROUND pid=$($fg.ProcId) minimized=$($fg.Minimized) is_agent=$isAgent title=$($fg.Title)"
} else {
  "FOREGROUND=none"
}
