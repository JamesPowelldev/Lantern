@echo off
rem One-time install of the Lantern narrator (Kokoro text-to-speech, runs offline).
cd /d "%~dp0"
if not exist venv python -m venv venv
venv\Scripts\python -m pip install --upgrade pip
rem GPU build (NVIDIA). It falls back to the CPU automatically when no NVIDIA GPU is present.
venv\Scripts\python -m pip install kokoro-onnx soundfile "onnxruntime-gpu[cuda,cudnn]"
venv\Scripts\python -m pip uninstall -y onnxruntime
venv\Scripts\python -m pip install --force-reinstall --no-deps "onnxruntime-gpu[cuda,cudnn]"
if not exist models mkdir models
if not exist models\kokoro-v1.0.onnx curl -L -o models\kokoro-v1.0.onnx https://github.com/thewh1teagle/kokoro-onnx/releases/download/model-files-v1.0/kokoro-v1.0.onnx
if not exist models\voices-v1.0.bin curl -L -o models\voices-v1.0.bin https://github.com/thewh1teagle/kokoro-onnx/releases/download/model-files-v1.0/voices-v1.0.bin
echo.
echo Narrator installed.
pause
