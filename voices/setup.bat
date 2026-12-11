@echo off
rem Lantern voice lab: installs Applio (RVC voice conversion + training) into voices\applio.
rem Needs: git, uv (https://docs.astral.sh/uv/), an NVIDIA GPU. Downloads about 6 GB.
setlocal
cd /d "%~dp0"
if not exist applio\core.py git clone --depth 1 https://github.com/IAHispano/Applio.git applio || goto :err
cd applio
if not exist venv\Scripts\python.exe uv venv --python 3.12 venv || goto :err
uv pip install --python venv\Scripts\python.exe -r requirements-engine.txt --extra-index-url https://download.pytorch.org/whl/cu128 --index-strategy unsafe-best-match || goto :err
venv\Scripts\python.exe core.py prerequisites --pretraineds-hifigan --models --no-exe || goto :err
echo.
echo Voice lab installed. Restart Lantern, then open Listen ^> Your voices.
pause
exit /b 0
:err
echo Setup failed - see the messages above.
pause
exit /b 1
