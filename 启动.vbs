Option Explicit
Dim fso, shell, appDir, nodeExe, serverFile, command
Set fso = CreateObject("Scripting.FileSystemObject")
Set shell = CreateObject("WScript.Shell")
appDir = fso.GetParentFolderName(WScript.ScriptFullName)
nodeExe = shell.ExpandEnvironmentStrings("%USERPROFILE%") & "\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\node\bin\node.exe"
If Not fso.FileExists(nodeExe) Then
  nodeExe = shell.ExpandEnvironmentStrings("%ProgramFiles%") & "\nodejs\node.exe"
End If
If Not fso.FileExists(nodeExe) Then nodeExe = "node.exe"
serverFile = appDir & "\server.mjs"
shell.CurrentDirectory = appDir
command = """" & nodeExe & """ """ & serverFile & """ --open"
shell.Run command, 0, False
