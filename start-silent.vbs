Set fso = CreateObject("Scripting.FileSystemObject")
Set shell = CreateObject("WScript.Shell")
baseDir = fso.GetParentFolderName(WScript.ScriptFullName)

On Error Resume Next
Set http = CreateObject("MSXML2.XMLHTTP")
http.Open "GET", "http://127.0.0.1:3001/api/version", False
http.Send
alreadyRunning = (Err.Number = 0 And http.Status = 200)
On Error GoTo 0

If Not alreadyRunning Then
  shell.CurrentDirectory = baseDir
  shell.Run "node """ & baseDir & "\server.js""", 0, False
End If
