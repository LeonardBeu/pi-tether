@echo off
rem The plain shell lacks the MSVC environment; cargo needs vcvars64 for link.exe.
call "C:\Program Files (x86)\Microsoft Visual Studio\18\BuildTools\VC\Auxiliary\Build\vcvars64.bat" >nul
cargo %*
