@echo off
title 正二系列動態槓桿調節系統 PWA (V4.0)
chcp 65001 >nul
echo ========================================================
echo  🚀 正二系列動態槓桿調節系統 PWA (V4.0) 正在啟動...
echo  - 台股標的：0050 原型 / 00631L 正二 / 00685L 群益正二
echo  - 美股標的：QQQM 原型 / QLD 正二
echo ========================================================
echo.
echo 正在啟動後端資料伺服器並預熱快取 (Port 3000)...
start /b "" cmd /c "timeout /t 2 /nobreak >nul && start http://localhost:3000"
node server.js
pause
